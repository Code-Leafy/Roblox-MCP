#!/usr/bin/env node
// Bench harness: boots BUILT bridge (../dist/bridge.js) in-process on a free
// port, drives N fake loader clients over real HTTP long-poll, measures
// submit->result RTT, wake latency, sequential + parallel (in-flight 8)
// throughput, and idle-poll cadence effect (immediate re-poll vs 250ms gap).
//
// Usage: node scripts/bench-bridge.mjs [--clients N] [--jobs N]
//        [--payload small|medium|large|mixed|<bytes>] [--inflight N]
//        [--idle-ms 250] [--max-ms 55000]
// Output: human lines, then a final `JSON {...}` summary line.
// Always closes the bridge. Bounded by --max-ms (default 55s).
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.ROBLOX_MCP_TOKEN;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distBridge = resolve(root, "dist", "bridge.js");
if (!existsSync(distBridge)) {
  console.error(`built bridge not found at ${distBridge} — run: npm run build`);
  process.exit(2);
}
const { createBridge } = await import(pathToFileURL(distBridge).href);

// ---------- args ----------
function parseArgs(argv) {
  const a = { clients: 4, jobs: 40, payload: "mixed", inflight: 8, idleMs: 250, maxMs: 55000 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--clients") { a.clients = clampInt(v, 1, 64); i++; }
    else if (k === "--jobs") { a.jobs = clampInt(v, 1, 100000); i++; }
    else if (k === "--payload") { a.payload = String(v ?? "mixed"); i++; }
    else if (k === "--inflight") { a.inflight = clampInt(v, 1, 64); i++; }
    else if (k === "--idle-ms") { a.idleMs = clampInt(v, 0, 60000); i++; }
    else if (k === "--max-ms") { a.maxMs = clampInt(v, 1000, 600000); i++; }
    else if (k === "--help" || k === "-h") { console.log("usage: bench-bridge.mjs [--clients N] [--jobs N] [--payload small|medium|large|mixed|<bytes>] [--inflight N] [--idle-ms ms] [--max-ms ms]"); process.exit(0); }
  }
  return a;
}
function clampInt(v, lo, hi) { const n = parseInt(String(v), 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; }
const args = parseArgs(process.argv.slice(2));
const PAYLOAD_BYTES = { small: 64, medium: 8 * 1024, large: 256 * 1024 };
function payloadBytesFor(seq) {
  if (/^\d+$/.test(args.payload)) return clampInt(args.payload, 0, 8 * 1024 * 1024);
  if (args.payload in PAYLOAD_BYTES) return PAYLOAD_BYTES[args.payload];
  const classes = [PAYLOAD_BYTES.small, PAYLOAD_BYTES.medium, PAYLOAD_BYTES.large];
  return classes[seq % classes.length]; // mixed (default): cycles classes
}
function payloadClass(bytes) {
  if (bytes <= 64) return "small";
  if (bytes <= 8 * 1024) return "medium";
  return "large";
}

// ---------- stats (nearest-rank, mirrors src/perf/metrics.ts) ----------
function summarize(samples) {
  if (!samples.length) return { count: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const s = [...samples].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  const mean = s.reduce((acc, v) => acc + v, 0) / s.length;
  return { count: s.length, min: round2(s[0]), p50: round2(q(50)), p95: round2(q(95)), max: round2(s[s.length - 1]), mean: round2(mean) };
}
const round2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => res(port));
    });
  });
}

// ---------- fake loader clients ----------
class FakeLoader {
  constructor(base, key, state) {
    this.base = base; this.key = key; this.state = state;
    this.stopFlag = false; this.controller = null; this.pollCount = 0; this.jobsServed = 0;
    this.loop = this.run();
  }
  async run() {
    while (!this.stopFlag) {
      this.controller = new AbortController();
      const pollTimeout = setTimeout(() => { try { this.controller.abort(); } catch {} }, 12000);
      let res;
      const pollStart = Date.now();
      try {
        res = await fetch(`${this.base}/poll?client_key=${encodeURIComponent(this.key)}`, { signal: this.controller.signal });
      } catch {
        clearTimeout(pollTimeout);
        if (this.stopFlag) break;
        await sleep(2); continue;
      }
      clearTimeout(pollTimeout);
      this.pollCount++;
      if (res.status === 204) {
        // No job. Immediate mode: tiny backoff avoids a hot spin when the
        // bridge replaces this waiter with another client's poll (current
        // single-pollWaiter bridge returns 204 to the replaced waiter).
        // Idle mode: sleep the full cadence gap between polls.
        const gap = this.state.idleMs > 0 ? this.state.idleMs : 2;
        // In immediate mode the next poll is issued right away (2ms anti-spin).
        // In idle mode the client is NOT holding a poll for idleMs.
        await sleep(gap);
        continue;
      }
      if (res.status !== 200) { await sleep(2); continue; }
      const receivedAt = Date.now();
      let job;
      try { job = await res.json(); } catch { continue; }
      if (job.payload?.seq === -1) {
        this.state.probeServedBy = this.key;
      } else {
        this.state.jobReceived.push({ id: job.id, at: receivedAt, key: this.key });
        this.state.servedBy.set(job.id, this.key);
      }
      // Echo payload size class: return a string of the same byte size.
      const padLen = typeof job.payload?.pad === "string" ? job.payload.pad.length : 0;
      const value = { seq: job.payload?.seq ?? -1, bytes: padLen, echo: "x".repeat(padLen) };
      try {
        await fetch(`${this.base}/result`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: job.id, client_key: this.key, ok: true, value }),
        });
        this.jobsServed++;
        // Idle-cadence model: a polling loader that sleeps between cycles
        // is not holding a poll right after a result; a submit landing in
        // that gap waits up to idleMs for the next poll. Immediate mode: 0.
        if (this.state.idleMs > 0) await sleep(this.state.idleMs);
      } catch { /* bridge stopping */ }
      void pollStart;
    }
  }
  stop() { this.stopFlag = true; try { this.controller?.abort(); } catch {} }
}

// ---------- targeted-submit feature detection ----------
// Parallel multi-client worker may add submitJob opts carrying {clientKey}.
// Feature-detect WITHOUT assuming a form: (1) fn.length / source text,
// (2) a single live probe trying the 4th-arg object form and observing
// which fake client actually receives the job. No probe if source is clean.
async function detectTargeted(bridge, state, loaders) {
  const fn = bridge.submitJob;
  const src = (() => { try { return Function.prototype.toString.call(fn); } catch { return ""; } })();
  const bySource = /clientKey|targetClientKey|target_key/.test(src);
  const byLength = typeof fn.length === "number" && fn.length >= 4;
  if (!bySource && !byLength) return { targeted: false, form: null, note: "submitJob source/length exposes no clientKey opt; single-client mode" };
  // Probe target is deliberately NOT the last-created loader (the likely
  // untargeted "active session"), so recipient == target proves routing.
  const targetKey = (loaders[1] ?? loaders[0])?.key ?? "fake0";
  const forms = [
    ["opts3", (tk) => bridge.submitJob("bench-probe", { seq: -1, pad: "" }, { clientKey: tk, timeoutMs: 4000 })],
    ["opts4", (tk) => bridge.submitJob("bench-probe", { seq: -1, pad: "" }, 4000, { clientKey: tk })],
  ];
  for (const [form, call] of forms) {
    state.probeServedBy = null;
    const t0 = Date.now();
    let probePromise;
    try { probePromise = call(targetKey); } catch { continue; }
    const raced = await Promise.race([
      probePromise.then(() => ({ ok: true }), (e) => ({ ok: false, e: String(e && e.message || e) })),
      sleep(4500).then(() => ({ ok: false, e: "probe timeout" })),
    ]);
    if (raced.ok && state.probeServedBy === targetKey) {
      return { targeted: true, form, note: `submitJob exposes client opt (len=${fn.length}, sourceHit=${bySource}); ${form} probe (${Date.now() - t0}ms) delivered to intended ${targetKey}` };
    }
    if (raced.ok) {
      // Resolved but wrong recipient: form accepted, routing not honored.
      continue;
    }
  }
  return { targeted: false, form: null, note: "clientKey opt present in source/length but no probe form delivered to intended client; single-client mode" };
}

// ---------- main ----------
const startedAt = Date.now();
const deadline = startedAt + args.maxMs;
const port = await freePort();
const bridge = createBridge(port);
await bridge.start();
const base = `http://127.0.0.1:${port}`;
const state = { idleMs: 0, submittedAt: new Map(), wakeLatencies: [], servedBy: new Map(), submitTimes: [], jobReceived: [] };
const loaders = [];
const summary = {
  clients: args.clients, jobsPerPhase: args.jobs, payload: args.payload,
  inflight: args.inflight, idleMs: args.idleMs, bridgePort: port,
  targetedSubmit: null, phases: {}, errors: [],
};
try {
  for (let i = 0; i < args.clients; i++) loaders.push(new FakeLoader(base, `fake${i}`, state));
  await sleep(30); // let first polls register

  const targeted = await detectTargeted(bridge, state, loaders);
  summary.targetedSubmit = targeted;
  console.log(`[bench] clients=${args.clients} jobs/phase=${args.jobs} payload=${args.payload} inflight=${args.inflight} targeted=${targeted.targeted} (${targeted.note})`);

  // Per-phase result buckets keyed by payload class.
  async function submitOne(seq, phaseTag) {
    const bytes = payloadBytesFor(seq);
    const payload = { seq, bytes, sizeClass: payloadClass(bytes), pad: "x".repeat(bytes) };
    const t0 = Date.now();
    // Half the load targeted when supported (parallel phase only calls with useTarget).
    const useTarget = targeted.targeted && seq % 2 === 0;
    // Round-robin the targeted half across ALL clients (seq/2), not seq%clients
    // (which on even seqs only ever targets even-indexed clients).
    const targetKey = `fake${Math.floor(seq / 2) % args.clients}`;
    let p;
    try {
      if (useTarget && targeted.form === "opts3") {
        p = bridge.submitJob("bench", payload, { clientKey: targetKey, timeoutMs: 20000 });
      } else if (useTarget) {
        p = bridge.submitJob("bench", payload, 20000, { clientKey: targetKey });
      } else {
        p = bridge.submitJob("bench", payload, 20000);
      }
    } catch (e) {
      summary.errors.push(`${phaseTag} seq=${seq} submit threw: ${e.message}`);
      return null;
    }
    // Wake-latency FIFO matching: bridge does not expose job ids before
    // delivery, and deliveries are FIFO (queue shift / waiter wake in submit
    // order), so the i-th received job matches the i-th submit time.
    state.submitTimes.push(t0);
    pendingTimes.push(t0);
    const result = await p;
    const rtt = Date.now() - t0;
    pendingTimes.splice(pendingTimes.indexOf(t0), 1);
    if (!result.ok) summary.errors.push(`${phaseTag} seq=${seq} not ok: ${result.error ?? "unknown"}`);
    return { rtt, bytes, result };
  }
  const pendingTimes = [];

  async function runSequential(n, tag) {
    const rtts = []; const byClass = { small: [], medium: [], large: [] };
    const tPhase = Date.now();
    let done = 0;
    for (let seq = 0; seq < n; seq++) {
      if (Date.now() > deadline) { summary.errors.push(`${tag}: deadline hit at ${done}/${n}`); break; }
      const r = await submitOne(seq, tag);
      if (r) { rtts.push(r.rtt); byClass[payloadClass(r.bytes)].push(r.rtt); done++; }
    }
    const wallMs = Date.now() - tPhase;
    return { jobs: done, wallMs, throughputJobsPerSec: done > 0 ? round2((done / wallMs) * 1000) : 0, rttMs: summarize(rtts), byClass: { small: summarize(byClass.small), medium: summarize(byClass.medium), large: summarize(byClass.large) } };
  }

  async function runParallel(n, tag) {
    const rtts = []; const byClass = { small: [], medium: [], large: [] };
    const tPhase = Date.now();
    let done = 0;
    for (let baseSeq = 0; baseSeq < n; baseSeq += args.inflight) {
      if (Date.now() > deadline) { summary.errors.push(`${tag}: deadline hit at ${done}/${n}`); break; }
      const batch = [];
      for (let k = 0; k < args.inflight && baseSeq + k < n; k++) batch.push(submitOne(baseSeq + k, tag));
      const results = await Promise.all(batch);
      for (const r of results) if (r) { rtts.push(r.rtt); byClass[payloadClass(r.bytes)].push(r.rtt); done++; }
    }
    const wallMs = Date.now() - tPhase;
    return { jobs: done, wallMs, throughputJobsPerSec: done > 0 ? round2((done / wallMs) * 1000) : 0, rttMs: summarize(rtts), byClass: { small: summarize(byClass.small), medium: summarize(byClass.medium), large: summarize(byClass.large) } };
  }

  summary.phases.sequential = await runSequential(args.jobs, "sequential");
  console.log(`[bench] sequential: ${summary.phases.sequential.jobs} jobs in ${summary.phases.sequential.wallMs}ms = ${summary.phases.sequential.throughputJobsPerSec} jobs/s p50=${summary.phases.sequential.rttMs.p50}ms p95=${summary.phases.sequential.rttMs.p95}ms max=${summary.phases.sequential.rttMs.max}ms`);

  summary.phases.parallel = await runParallel(args.jobs, "parallel");
  console.log(`[bench] parallel(inflight=${args.inflight}): ${summary.phases.parallel.jobs} jobs in ${summary.phases.parallel.wallMs}ms = ${summary.phases.parallel.throughputJobsPerSec} jobs/s p50=${summary.phases.parallel.rttMs.p50}ms p95=${summary.phases.parallel.rttMs.p95}ms max=${summary.phases.parallel.rttMs.max}ms`);

  // Idle-cadence phase: clients sleep idleMs between polls (not holding a
  // long-poll), so a submit waits on average idleMs/2 for the next poll.
  const idleN = Math.min(10, args.jobs);
  state.idleMs = args.idleMs;
  await sleep(args.idleMs + 20); // let in-flight polls 204 and cadence settle
  summary.phases.idleCadence = await runSequential(idleN, "idle");
  state.idleMs = 0;
  console.log(`[bench] idle-cadence(${args.idleMs}ms gap): ${summary.phases.idleCadence.jobs} jobs p50=${summary.phases.idleCadence.rttMs.p50}ms p95=${summary.phases.idleCadence.rttMs.p95}ms max=${summary.phases.idleCadence.rttMs.max}ms (vs immediate sequential p95=${summary.phases.sequential.rttMs.p95}ms)`);

  // Wake latency: submit -> job delivered to a fake loader, FIFO-matched
  // (i-th delivery vs i-th submit; deliveries are FIFO per bridge queue).
  const wakeSamples = state.jobReceived
    .map((rec, i) => (state.submitTimes[i] !== undefined ? rec.at - state.submitTimes[i] : -1))
    .filter((v) => v >= 0);
  summary.wakeLatencyMs = summarize(wakeSamples);
  summary.wakeLatencyNote = wakeSamples.length
    ? "FIFO-matched submit->poll-delivery (bridge queue is FIFO; job ids are not exposed pre-delivery)"
    : "no FIFO samples; use rttMs as upper bound (wake <= rtt)";
  summary.loaderPolls = loaders.map((l) => ({ key: l.key, polls: l.pollCount, served: l.jobsServed }));
  summary.wallMs = Date.now() - startedAt;
  summary.verdictHints = {
    p95TargetMs: 100, p95AtIdleTargetMs: 350, throughputFloorJobsPerSec: 200,
    multiClientThroughputFloorJobsPerSec: 400, maxInFlightPerClient: 8,
    sequentialP95Pass: summary.phases.sequential.rttMs.p95 <= 100,
    idleP95Pass: summary.phases.idleCadence.rttMs.p95 <= 350,
    sequentialThroughputPass: summary.phases.sequential.throughputJobsPerSec >= 200,
    parallelThroughputPass: summary.phases.parallel.throughputJobsPerSec >= 400,
  };
  console.log(`[bench] done in ${summary.wallMs}ms errors=${summary.errors.length}`);
  for (const e of summary.errors.slice(0, 10)) console.log(`[bench] ERROR ${e}`);
} catch (e) {
  summary.errors.push(`fatal: ${e && e.stack || e}`);
  console.log(`[bench] FATAL ${e && e.message || e}`);
} finally {
  for (const l of loaders) l.stop();
  try { await sleep(20); } catch {}
  try { await bridge.stop(); } catch {}
}
console.log("JSON " + JSON.stringify(summary));
process.exit(summary.errors.length && !summary.phases.sequential?.jobs ? 1 : 0);
