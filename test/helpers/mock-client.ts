// Test-only fake Roblox client for replaying real bridge HTTP.
//
// Talks the real loopback bridge routes: POST /capabilities, long-poll
// GET /poll, POST /result. No executor, no Roblox APIs, no network beyond
// 127.0.0.1. Erasable TS only (interfaces / type annotations / `as`) so it
// runs directly under `node --experimental-strip-types`.
//
// Token contract mirrored here (frozen): send `x-roblox-mcp-token` when a
// token is available; resolve it from ROBLOX_MCP_TOKEN env first (tests set
// it), else `.roblox-mcp/bridge-token` if present, else send no token header.
// Every request also advertises `X-Roblox-Mcp-Protocol: 14`.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MOCK_PROTOCOL_VERSION = "14";
export const TOKEN_HEADER = "x-roblox-mcp-token";
export const PROTOCOL_HEADER = "X-Roblox-Mcp-Protocol";

export type TokenSource = "env" | "bridge-token" | "option" | "none";

export interface TokenResolution {
  token: string | null;
  source: TokenSource;
  path?: string;
}

/** Resolve the bridge token: env override, then .roblox-mcp/bridge-token, else none. */
export function resolveBridgeToken(projectDir: string = process.cwd()): TokenResolution {
  const envToken = process.env.ROBLOX_MCP_TOKEN;
  if (typeof envToken === "string" && envToken.length > 0) {
    return { token: envToken, source: "env" };
  }
  const tokenPath = resolve(projectDir, ".roblox-mcp", "bridge-token");
  if (existsSync(tokenPath)) {
    const text = readFileSync(tokenPath, "utf8").trim();
    if (text.length > 0) return { token: text, source: "bridge-token", path: tokenPath };
  }
  return { token: null, source: "none" };
}

export interface MockCapabilityReport {
  client_key?: string;
  executor?: string;
  scannedAt?: string;
  present: Record<string, string>;
  missing: string[];
  raw?: Record<string, unknown>;
}

export interface MockJob {
  id: string;
  kind: string;
  payload: unknown;
  timeoutMs?: number;
}

export interface MockJobFixture {
  kind: string;
  payload: unknown;
}

export interface MockResultFixture {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: unknown;
}

export interface MockKindFixture {
  job: MockJobFixture;
  result: MockResultFixture;
}

export interface MockReplayFixture {
  description?: string;
  protocol?: string;
  client_key?: string;
  kinds: Record<string, MockKindFixture>;
}

export interface MockFixtures {
  capabilities: MockCapabilityReport;
  replay: MockReplayFixture;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const MOCK_FIXTURE_DIR = resolve(HERE, "..", "fixtures", "mock-client");

/** Load the checked-in mock-client fixtures (capabilities + poll/result payloads). */
export function loadMockFixtures(): MockFixtures {
  const capabilitiesPath = join(MOCK_FIXTURE_DIR, "capabilities.json");
  const replayPath = join(MOCK_FIXTURE_DIR, "poll-result-http.json");
  const capabilities = JSON.parse(readFileSync(capabilitiesPath, "utf8")) as MockCapabilityReport;
  const replay = JSON.parse(readFileSync(replayPath, "utf8")) as MockReplayFixture;
  return { capabilities, replay };
}

export interface MockClientOptions {
  base: string;
  clientKey: string;
  /** undefined -> resolveBridgeToken(); null -> no token header; string -> literal token. */
  token?: string | null;
  protocol?: string;
  capabilities?: MockCapabilityReport;
  replay?: MockReplayFixture;
  /** false = receive /poll jobs but never POST /result (timeout / crash simulation). */
  autoAnswer?: boolean;
}

export interface PollRequestOptions {
  headers?: Record<string, string>;
  /** Present = override the instance token for this request (null omits the header). */
  token?: string | null;
  signal?: AbortSignal;
}

interface JobWaiter {
  resolve: (job: MockJob) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ResultPostError {
  jobId: string;
  status: number;
  body: string;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveP) => {
    const timer = setTimeout(resolveP, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/** Poll a predicate until true or fail with a clear label (bounded, deterministic). */
export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number = 2000,
  label: string = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  if (predicate()) return;
  throw new Error(`waitForCondition: ${label} not met within ${timeoutMs}ms`);
}

export interface DeadlineResult {
  status: number | null;
  timedOut: boolean;
  body: string;
  error: string | null;
}

/** Run one HTTP request with a hard deadline; aborting reports timedOut=true. */
export async function fetchWithinDeadline(
  makeRequest: (signal: AbortSignal) => Promise<Response>,
  timeoutMs: number,
): Promise<DeadlineResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await makeRequest(controller.signal);
    const body = await res.text().catch(() => "");
    return { status: res.status, timedOut: false, body, error: null };
  } catch (e) {
    return { status: null, timedOut, body: "", error: errorMessage(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fake Roblox loader-side client. Connect posts capabilities and starts the
 * long-poll loop; each polled job is answered from the replay fixture for its
 * kind (unless autoAnswer is false). All requests carry the resolved token
 * header (when present) and the protocol header.
 */
export class MockClient {
  readonly base: string;
  readonly clientKey: string;
  readonly token: string | null;
  readonly tokenSource: TokenSource;
  readonly protocol: string;
  readonly capabilitiesFixture: MockCapabilityReport | null;
  readonly replay: MockReplayFixture | null;
  autoAnswer: boolean;

  capabilitiesPosts: number;
  pollsAccepted: number;
  pollsEmpty: number;
  jobsReceived: MockJob[];
  resultsPosted: number;
  resultErrors: ResultPostError[];
  errors: string[];

  private running: boolean;
  private abort: AbortController | null;
  private pollPromise: Promise<void> | null;
  private jobQueue: MockJob[];
  private jobWaiters: JobWaiter[];

  constructor(opts: MockClientOptions) {
    this.base = opts.base;
    this.clientKey = opts.clientKey;
    if (opts.token !== undefined) {
      this.token = opts.token;
      this.tokenSource = opts.token === null ? "none" : "option";
    } else {
      const resolved = resolveBridgeToken();
      this.token = resolved.token;
      this.tokenSource = resolved.source;
    }
    this.protocol = typeof opts.protocol === "string" && opts.protocol.length > 0 ? opts.protocol : MOCK_PROTOCOL_VERSION;
    this.capabilitiesFixture = opts.capabilities ?? null;
    this.replay = opts.replay ?? null;
    this.autoAnswer = opts.autoAnswer !== false;

    this.capabilitiesPosts = 0;
    this.pollsAccepted = 0;
    this.pollsEmpty = 0;
    this.jobsReceived = [];
    this.resultsPosted = 0;
    this.resultErrors = [];
    this.errors = [];

    this.running = false;
    this.abort = null;
    this.pollPromise = null;
    this.jobQueue = [];
    this.jobWaiters = [];
  }

  private baseHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      [PROTOCOL_HEADER]: this.protocol,
      ...(extra ?? {}),
    };
    if (this.token !== null && this.token.length > 0) headers[TOKEN_HEADER] = this.token;
    return headers;
  }

  pollUrl(): string {
    return `${this.base}/poll?client_key=${encodeURIComponent(this.clientKey)}`;
  }

  /** POST the canned capabilities report (client_key injected from this client). */
  async postCapabilities(override?: Partial<MockCapabilityReport>): Promise<{ status: number; body: unknown; text: string }> {
    if (!this.capabilitiesFixture) throw new Error("MockClient.postCapabilities: no capabilities fixture configured");
    const payload: Record<string, unknown> = {
      ...this.capabilitiesFixture,
      ...(override ?? {}),
      client_key: this.clientKey,
    };
    const res: Response = await fetch(`${this.base}/capabilities?client_key=${encodeURIComponent(this.clientKey)}`, {
      method: "POST",
      headers: this.baseHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (res.status === 200) this.capabilitiesPosts += 1;
    else this.errors.push(`capabilities HTTP ${res.status}: ${text.slice(0, 200)}`);
    return { status: res.status, body, text };
  }

  /** Normal connect: POST /capabilities (when configured), then start long-polling. */
  async connect(): Promise<void> {
    if (this.capabilitiesFixture) {
      const res = await this.postCapabilities();
      if (res.status !== 200) {
        throw new Error(`MockClient.connect: POST /capabilities returned ${res.status}: ${res.text.slice(0, 200)}`);
      }
    }
    this.startPolling();
  }

  startPolling(): void {
    if (this.running) return;
    this.running = true;
    const controller = new AbortController();
    this.abort = controller;
    this.pollPromise = this.pollLoop(controller.signal);
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (this.running && !signal.aborted) {
      try {
        const res: Response = await fetch(this.pollUrl(), { method: "GET", headers: this.baseHeaders(), signal });
        if (signal.aborted || !this.running) break;
        if (res.status === 204) {
          this.pollsEmpty += 1;
          await res.arrayBuffer().catch(() => undefined);
          continue;
        }
        if (res.status === 200) {
          this.pollsAccepted += 1;
          const job = (await res.json()) as MockJob;
          this.recordJob(job);
          if (this.autoAnswer) {
            try {
              await this.answerJob(job);
            } catch (e) {
              this.errors.push(`result POST error for ${job.kind}: ${errorMessage(e)}`);
            }
          }
          continue;
        }
        const text = await res.text().catch(() => "");
        this.errors.push(`poll HTTP ${res.status}: ${text.slice(0, 200)}`);
        if (res.status === 401 || res.status === 403 || res.status === 404) break;
        await delay(50);
      } catch (e) {
        if (signal.aborted || !this.running) break;
        this.errors.push(`poll fetch error: ${errorMessage(e)}`);
        await delay(50);
      }
    }
  }

  private recordJob(job: MockJob): void {
    this.jobsReceived.push(job);
    const waiter = this.jobWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(job);
    } else {
      this.jobQueue.push(job);
    }
  }

  private async answerJob(job: MockJob): Promise<void> {
    const kindFixture = this.replay ? this.replay.kinds[job.kind] : undefined;
    const fixtureResult: MockResultFixture = kindFixture
      ? kindFixture.result
      : { ok: false, error: `mock-client: no replay fixture for job kind "${job.kind}"` };
    const body = { ...fixtureResult, id: job.id, client_key: this.clientKey };
    const res: Response = await fetch(`${this.base}/result`, {
      method: "POST",
      headers: this.baseHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => "");
    if (res.status === 200) this.resultsPosted += 1;
    else this.resultErrors.push({ jobId: job.id, status: res.status, body: text.slice(0, 200) });
  }

  /** Resolve with the next polled job (queued or future); rejects after timeoutMs. */
  nextJob(timeoutMs: number = 2000): Promise<MockJob> {
    const queued = this.jobQueue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<MockJob>((resolveP, rejectP) => {
      let timer: NodeJS.Timeout;
      const waiter: JobWaiter = {
        resolve: (job: MockJob) => {
          clearTimeout(timer);
          resolveP(job);
        },
        reject: rejectP,
        timer: undefined as unknown as NodeJS.Timeout,
      };
      timer = setTimeout(() => {
        const idx = this.jobWaiters.indexOf(waiter);
        if (idx >= 0) this.jobWaiters.splice(idx, 1);
        rejectP(new Error(`MockClient.nextJob: no /poll job within ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      waiter.timer = timer;
      this.jobWaiters.push(waiter);
    });
  }

  /** Low-level authenticated (unless overridden) GET /poll for auth/Origin probes. */
  async requestPoll(opts?: PollRequestOptions): Promise<Response> {
    const headers = this.baseHeaders(opts?.headers);
    if (opts && Object.prototype.hasOwnProperty.call(opts, "token")) {
      delete headers[TOKEN_HEADER];
      if (typeof opts.token === "string" && opts.token.length > 0) headers[TOKEN_HEADER] = opts.token;
    }
    const init: RequestInit = { method: "GET", headers };
    if (opts?.signal) init.signal = opts.signal;
    return fetch(this.pollUrl(), init);
  }

  /** Stop polling (aborts the in-flight long-poll) and fail pending nextJob waiters. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.abort) this.abort.abort();
    const pending = this.pollPromise;
    this.pollPromise = null;
    this.abort = null;
    if (pending) await pending.catch(() => undefined);
    for (const waiter of this.jobWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MockClient stopped before receiving a job"));
    }
  }
}
