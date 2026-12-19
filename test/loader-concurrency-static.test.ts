// Static checks over roblox/loader.lua for the thread-per-job dispatch rework
// (research/max-perf.md "Loader thread-per-job spec", subtask 4). The loader is
// Luau and is never compiled by tsc; there is no Luau runtime in this repo, so
// these assertions pin the concurrency contract in the source text only.
// Run: node --experimental-strip-types --test test/loader-concurrency-static.test.ts
//      (run together with loader-static.test.ts and loader-jobs-static.test.ts)
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function section(startMarker: string, endMarker: string): string {
  const start: number = src.indexOf(startMarker);
  assert.ok(start >= 0, `marker present: ${startMarker}`);
  const end: number = src.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `end marker present after ${startMarker}: ${endMarker}`);
  return src.slice(start, end);
}

const concurrencyBlock: string = section(
  "-- Thread-per-job dispatch: FIFO queue + concurrency semaphore.",
  "-- JSON: HttpService when available",
);
const enqueueBlock: string = section("local function enqueueJob(job)", "local function dequeueJob()");
const dequeueBlock: string = section("local function dequeueJob()", "local function discardQueuedJobs(reason)");
const discardBlock: string = section("local function discardQueuedJobs(reason)", "pumpQueue = function()");
const pumpBlock: string = section("pumpQueue = function()", "local function startDrainWatchdog()");
const collectBlock: string = section("local function collectJobLogs(jobId, startSeq)", "-- JSON: HttpService when available");
const dispatchBlock: string = section("local function dispatchJob(", "runJobThread = function(ticket)");
const workerBlock: string = section("runJobThread = function(ticket)", "local function pollLoop()");
const pollBlock: string = section("local function pollLoop()", "-- Bootstrap");
const shutdownBlock: string = section("HANDLERS.shutdown = function(", "-- Game info / teleport");
const appendBlock: string = section("local function appendConsole(level, ...)", "postLogEntry = function(entry)");

// ---------------------------------------------------------------------------
// Dispatcher stays thin + thread per job
// ---------------------------------------------------------------------------

test("loader concurrency: poll loop only parses, enqueues and re-polls - never runs a handler", () => {
  // The dispatcher thread re-polls from the same loop body.
  assert.match(pollBlock, /while STATE\.active do/);
  assert.match(pollBlock, /pcall\(httpRequest, "GET", POLL_URL, nil, nil\)/);
  // Job receipt: decodes, then enqueues through pcall - nothing else.
  assert.match(pollBlock, /local okDec, job = pcall\(jsonDecode, resp\.Body\)/);
  assert.match(pollBlock, /local okEnq, enqErr = pcall\(enqueueJob, job\)/);
  // No handler execution of any kind on the poll thread.
  assert.doesNotMatch(pollBlock, /HANDLERS\s*\[/);
  assert.doesNotMatch(pollBlock, /pcall\(handler/);
  assert.doesNotMatch(pollBlock, /dispatchJob\s*\(/);
  assert.doesNotMatch(pollBlock, /runJobThread\s*\(/);
  assert.doesNotMatch(pollBlock, /pumpQueue\s*\(/);
  // Enqueue is the last act of the job branch: the next statement is the loop
  // closing, so the loop is back on the wire immediately.
  const jb: string = pollBlock.slice(pollBlock.indexOf("local okDec, job"));
  const enqAt: number = jb.indexOf("pcall(enqueueJob, job)");
  assert.ok(enqAt > 0, "enqueue call inside the poll branch");
  const afterEnq: string = jb.slice(enqAt, enqAt + 400);
  assert.doesNotMatch(afterEnq, /waitSeconds\(1\)/, "no 1s backoff after accepting a job");
});

test("loader concurrency: every job runs on its own spawned thread (task.spawn path)", () => {
  // spawnThread prefers task.spawn (existing helper, preserved).
  assert.match(src, /TASK\.spawn\(fn\)/);
  const spawnIdx: number = src.indexOf("local function spawnThread(fn)");
  const pumpIdx: number = src.indexOf("pumpQueue = function()");
  assert.ok(spawnIdx >= 0 && spawnIdx < pumpIdx, "spawnThread helper is defined before the pump");
  // The pump spawns one thread per dequeued job.
  assert.match(pumpBlock, /spawnThread\(function\(\)\s*\n\s*runJobThread\(ticket\)\s*\n\s*end\)/);
  // The worker body is the per-thread entry point.
  assert.match(workerBlock, /STATE\.jobThreads\[th\] = ticket\.id/);
  assert.match(workerBlock, /local okRun, runErr = pcall\(dispatchJob, ticket\)/);
  assert.match(workerBlock, /STATE\.jobThreads\[th\] = nil/);
  // Forward declaration exists so the pump (defined before HANDLERS) can call it.
  const fwdIdx: number = src.indexOf("local runJobThread");
  assert.ok(fwdIdx >= 0 && fwdIdx < pumpIdx, "runJobThread is forward-declared before pumpQueue");
});

// ---------------------------------------------------------------------------
// Bounded concurrency: semaphore MAX_INFLIGHT = 4, FIFO overflow
// ---------------------------------------------------------------------------

test("loader concurrency: semaphore cap is exactly 4 and enforced before every spawn", () => {
  assert.match(concurrencyBlock, /local MAX_INFLIGHT = 4\n/);
  const defs: string[] = src.match(/MAX_INFLIGHT\s*=\s*\d+/g) ?? [];
  assert.ok(defs.length >= 1, "MAX_INFLIGHT defined");
  // Every numeric definition of the cap is exactly 4 (comment mentions included).
  for (const d of defs) assert.equal(d, "MAX_INFLIGHT = 4");
  const codeDefs: string[] = src.match(/local MAX_INFLIGHT\s*=\s*\d+/g) ?? [];
  assert.deepEqual(codeDefs, ["local MAX_INFLIGHT = 4"]);
  // Cap exposed on shared STATE for diagnostics.
  assert.match(concurrencyBlock, /STATE\.maxInflight = MAX_INFLIGHT/);
  assert.match(src, /maxInflight = MAX_INFLIGHT/);
  // Enforced at the top of the dispatch loop, before dequeue/spawn.
  assert.match(pumpBlock, /if STATE\.inflight >= MAX_INFLIGHT then break end/);
  const capAt: number = pumpBlock.indexOf("STATE.inflight >= MAX_INFLIGHT");
  const deqAt: number = pumpBlock.indexOf("dequeueJob()");
  const spawnAt: number = pumpBlock.indexOf("spawnThread(function()");
  assert.ok(capAt > 0 && capAt < deqAt && deqAt < spawnAt, "cap check precedes dequeue and spawn");
  // Slot accounting: acquire on spawn, release in the worker.
  assert.match(pumpBlock, /STATE\.inflight = STATE\.inflight \+ 1/);
  assert.match(workerBlock, /STATE\.inflight = STATE\.inflight - 1/);
  assert.match(workerBlock, /pumpQueue\(\)/, "a finishing worker hands its slot to the queue head");
  // Re-entrancy guard (inline-spawn fallback must not recurse the pump).
  assert.match(pumpBlock, /if STATE\.pumping then return end/);
  assert.match(pumpBlock, /STATE\.pumping = true/);
  assert.match(pumpBlock, /STATE\.pumping = false/);
  // No new workers once draining / deactivated.
  assert.match(pumpBlock, /if STATE\.draining or STATE\.active == false then return end/);
  assert.match(pumpBlock, /while STATE\.draining == false and STATE\.active ~= false do/);
});

test("loader concurrency: overflow queue is a FIFO with a head index (no O(n) table.remove churn)", () => {
  // Queue shape lives in STATE.
  assert.match(src, /queue = \{ items = \{\}, head = 1, count = 0 \}/);
  // Enqueue appends at head + count (order preserved, unbounded).
  assert.match(enqueueBlock, /q\.items\[q\.head \+ q\.count\] = ticket/);
  assert.match(enqueueBlock, /q\.count = q\.count \+ 1/);
  assert.match(enqueueBlock, /STATE\.queued = q\.count/);
  // Dequeue pops from the head by advancing the index, never by shifting.
  assert.match(dequeueBlock, /q\.items\[q\.head\] = nil/);
  assert.match(dequeueBlock, /q\.head = q\.head \+ 1/);
  assert.match(dequeueBlock, /q\.count = q\.count - 1/);
  assert.match(dequeueBlock, /if q\.count <= 0 then/);
  assert.match(dequeueBlock, /q\.items = \{\}/);
  // No table.remove on the job queue anywhere in the concurrency machinery.
  assert.doesNotMatch(concurrencyBlock, /table\.remove\(q\.items/);
  assert.doesNotMatch(concurrencyBlock, /table\.remove\(STATE\.queue/);
  // Spec stance is documented in the source: never drop, never reorder.
  assert.match(concurrencyBlock, /never dropped, never reordered/);
  assert.match(concurrencyBlock, /FIFO/);
});

// ---------------------------------------------------------------------------
// Result delivery from the worker thread
// ---------------------------------------------------------------------------

test("loader concurrency: worker POSTs its own /result exactly once with the captured client_key", () => {
  // Result shape carries client_key (spec 4) plus the preserved ok/logs/value|error.
  assert.match(
    dispatchBlock,
    /local result = \{ id = ticket\.id, client_key = ticket\.clientKey, ok = ok == true, logs = logs \}/,
  );
  assert.match(dispatchBlock, /if ticket\.posted then return false end/);
  assert.match(dispatchBlock, /ticket\.posted = true/);
  assert.match(dispatchBlock, /local okPost, errPost = pcall\(httpPostJson, "\/result", result\)/);
  // Exactly-once: the crash fallback only posts when dispatchJob never did.
  assert.match(workerBlock, /if ticket\.posted ~= true then/);
  assert.match(workerBlock, /pcall\(httpPostJson, "\/result", \{/);
  // The POST sits after the handler ran (static contract pinned by loader-static too).
  const handlerAt: number = dispatchBlock.indexOf("pcall(handler, payload)");
  const postAt: number = dispatchBlock.indexOf('httpPostJson, "/result"');
  assert.ok(handlerAt > 0 && postAt > handlerAt, "worker posts /result after the handler");
  // client_key captured at receipt into the ticket and pinned per loader instance.
  assert.match(enqueueBlock, /clientKey = STATE\.clientKey or "unknown"/);
  assert.match(src, /STATE\.clientKey = CLIENT_KEY/);
  assert.match(src, /STATE\.sessionKey = CLIENT_KEY \.\. "@" \.\. osDateISO\(\)/);
  // Ticket also remembers the session it belongs to (reload-takeover overlap guard).
  assert.match(enqueueBlock, /session = STATE\.sessionKey/);
  // Unsupported kinds still answer instead of dropping the bridge promise.
  assert.match(dispatchBlock, /ok, valueOrErr = false, "unsupported job kind: " \.\. tostringSafe\(kind\)/);
});

test("loader concurrency: logs are job-scoped from the dispatch seq stamped into the thread", () => {
  // startSeq is stamped when the job is handed to a worker (not at receipt).
  assert.match(pumpBlock, /ticket\.startSeq = STATE\.consoleSeq/);
  assert.ok(pumpBlock.indexOf("ticket.startSeq = STATE.consoleSeq") < pumpBlock.indexOf("spawnThread(function()"));
  assert.match(dispatchBlock, /local startSeq = ticket\.startSeq/);
  assert.match(dispatchBlock, /local logs = collectJobLogs\(ticket\.id, startSeq\)/);
  // Handler-returned logs (execute) are only a fallback when the scoped slice is empty.
  assert.match(dispatchBlock, /if #logs == 0 and type\(logsOverride\) == "table" then logs = logsOverride end/);
  // Print attribution: entries carry the jobId of the running worker coroutine.
  assert.match(appendBlock, /jobId = jobIdForCurrentThread\(\)/);
  // collectJobLogs: own tags + untagged-claimed-once, capped per job.
  assert.match(collectBlock, /if e\.jobId == jobId then/);
  assert.match(collectBlock, /elseif e\.jobId == nil then/);
  assert.match(collectBlock, /e\.jobId = jobId/);
  assert.match(collectBlock, /if #out > PER_JOB_LOG_CAP then/);
  assert.match(concurrencyBlock, /local PER_JOB_LOG_CAP = 200/);
  // Ring cap 500 stays untouched.
  assert.match(src, /local CONSOLE_CAP = 500/);
});

// ---------------------------------------------------------------------------
// Shutdown / takeover
// ---------------------------------------------------------------------------

test("loader concurrency: shutdown is prioritized, drops queued jobs without posting, and drains in-flight work", () => {
  assert.match(shutdownBlock, /STATE\.active = false/);
  assert.match(shutdownBlock, /STATE\.draining = true/);
  assert.match(shutdownBlock, /restoreConsoleIfOurs\(\)/);
  assert.match(shutdownBlock, /local discarded = discardQueuedJobs\("shutdown"\)/);
  assert.match(shutdownBlock, /startDrainWatchdog\(\)/);
  assert.match(shutdownBlock, /shutdown = true, queuedDiscarded = discarded, inflight = STATE\.inflight/);
  // Queue primitives are defined before the handler that calls them (upvalue scope).
  const discardDef: number = src.indexOf("local function discardQueuedJobs(reason)");
  const watchdogDef: number = src.indexOf("local function startDrainWatchdog()");
  const shutdownDef: number = src.indexOf("HANDLERS.shutdown = function(");
  assert.ok(discardDef > 0 && discardDef < shutdownDef, "discardQueuedJobs defined before HANDLERS.shutdown");
  assert.ok(watchdogDef > 0 && watchdogDef < shutdownDef, "startDrainWatchdog defined before HANDLERS.shutdown");
  // Queued-not-started jobs are dropped WITHOUT a /result POST (spec 6): posting
  // an error for a never-run job would poison telemetry; the bridge timeout covers it.
  assert.doesNotMatch(discardBlock, /httpPostJson/);
  assert.match(discardBlock, /local n = queueDepth\(\)/);
  assert.match(discardBlock, /STATE\.discardedJobs = \(STATE\.discardedJobs or 0\) \+ n/);
  assert.match(discardBlock, /return n/);
  assert.match(discardBlock, /dropped /);
  // Drain is bounded by a grace window; abandoning cannot kill a Luau thread.
  assert.match(concurrencyBlock, /local DRAIN_GRACE_SECONDS = 5/);
  assert.match(concurrencyBlock, /while waited < DRAIN_GRACE_SECONDS and STATE\.inflight > 0 do/);
  assert.match(concurrencyBlock, /Luau cannot preempt a running thread/);
  // Poll loop exit also stops the pump and drops what never started.
  const exitTail: string = pollBlock.slice(pollBlock.lastIndexOf("while STATE.active do"));
  assert.match(exitTail, /STATE\.draining = true/);
  assert.match(exitTail, /discardQueuedJobs\("poll loop stopped"\)/);
  assert.ok(exitTail.indexOf("discardQueuedJobs(\"poll loop stopped\")") > exitTail.indexOf("while STATE.active do"));
});

test("loader concurrency: reload takeover still deactivates the old instance and now also stops its pump", () => {
  const guardIdx: number = src.indexOf("existingGuard()");
  assert.ok(guardIdx >= 0, "existingGuard() lookup present");
  assert.ok(src.indexOf("existing.active = false", guardIdx) > guardIdx, "old instance deactivated");
  assert.ok(src.indexOf("existing.pollRunning = false", guardIdx) > guardIdx, "old poll loop deactivated");
  assert.ok(src.indexOf("existing.draining = true", guardIdx) > guardIdx, "old pump stopped on takeover");
  // Late results from old workers are documented as acceptable.
  const takeoverBlock: string = src.slice(guardIdx, src.indexOf("local STATE = {", guardIdx));
  assert.match(takeoverBlock, /late \/result/);
  assert.match(takeoverBlock, /cannot be preempted/);
});

// ---------------------------------------------------------------------------
// Preserved hardening contract (client_key, empty-Headers, handlers)
// ---------------------------------------------------------------------------

test("loader concurrency: preserved hardening - client_key poll URL, empty-Headers guard, all handlers", () => {
  assert.match(src, /local POLL_URL = BRIDGE_BASE \.\. "\/poll\?client_key=" \.\. CLIENT_KEY_ENC/);
  assert.match(src, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
  for (const kind of [
    "execute",
    "scan",
    "shutdown",
    "game_info",
    "teleport_to_place",
    "server_hop",
    "remote_spy_poll",
    "remote_spy_start",
    "console_read",
    "wait_for",
  ]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*="), `HANDLERS.${kind} preserved`);
  }
  // postLogEntry still posts /log with client_key (heartbeat path kept).
  assert.match(src, /httpPostJson, "\/log", \{\s*\n\s*level = entry\.level,/);
  // The static contract loader-static.test.ts pins: dispatchJob precedes the /result POST text.
  const dispatchIdx: number = src.indexOf("local function dispatchJob(");
  const postIdx: number = src.indexOf('httpPostJson, "/result"');
  assert.ok(dispatchIdx >= 0 && postIdx > dispatchIdx, "dispatchJob precedes httpPostJson /result");
});
