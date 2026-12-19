// Single-instance duplicate detection: pure decision + health probe (injected fetch).
// Run after build; imports from dist like sibling tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAddressInUse,
  probeExistingInstance,
  removeServerLock,
  shouldExitAsDuplicate,
  writeServerLock,
} from "../dist/bridge.js";

test("shouldExitAsDuplicate: ok:true + matching port only", () => {
  assert.equal(shouldExitAsDuplicate({ ok: true, port: 8787 }, 8787), true);
  assert.equal(shouldExitAsDuplicate({ ok: true, port: 9999 }, 8787), false, "port mismatch -> not duplicate");
  assert.equal(shouldExitAsDuplicate({ ok: false, port: 8787 }, 8787), false);
  assert.equal(shouldExitAsDuplicate({ port: 8787 }, 8787), false, "missing ok");
  assert.equal(shouldExitAsDuplicate(null, 8787), false);
  assert.equal(shouldExitAsDuplicate("health", 8787), false);
  assert.equal(shouldExitAsDuplicate([{ ok: true, port: 8787 }], 8787), false);
  assert.equal(shouldExitAsDuplicate({ ok: true, port: "8787" }, 8787), false, "string port does not match");
});

test("isAddressInUse detects EADDRINUSE only", () => {
  assert.equal(isAddressInUse(Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })), true);
  assert.equal(isAddressInUse(Object.assign(new Error("nope"), { code: "EACCES" })), false);
  assert.equal(isAddressInUse(new Error("boom")), false);
  assert.equal(isAddressInUse(null), false);
});

test("probeExistingInstance: injected fetch ok / non-ok / throw / bad json", async () => {
  const okFetch = (async () => ({ ok: true, json: async () => ({ ok: true, port: 8787 }) })) as unknown as typeof fetch;
  assert.equal(shouldExitAsDuplicate(await probeExistingInstance(8787, { fetchFn: okFetch }), 8787), true);

  const notOkFetch = (async () => ({ ok: false, json: async () => ({ ok: true, port: 8787 }) })) as unknown as typeof fetch;
  assert.equal(await probeExistingInstance(8787, { fetchFn: notOkFetch }), null);

  const throwFetch = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
  assert.equal(await probeExistingInstance(8787, { fetchFn: throwFetch }), null);

  const badJsonFetch = (async () => ({ ok: true, json: async () => { throw new Error("not json"); } })) as unknown as typeof fetch;
  assert.equal(await probeExistingInstance(8787, { fetchFn: badJsonFetch }), null);
});

test("probeExistingInstance hits loopback /health URL", async () => {
  let seenUrl = "";
  const fetchFn = (async (url: unknown) => {
    seenUrl = String(url);
    return { ok: true, json: async () => ({ ok: true, port: 1234 }) };
  }) as unknown as typeof fetch;
  const health = await probeExistingInstance(1234, { fetchFn });
  assert.equal(seenUrl, "http://127.0.0.1:1234/health");
  assert.equal(shouldExitAsDuplicate(health, 1234), true);
});

test("server lockfile: write contains pid/port/startedAt (+nonce/tokenHash identity), remove deletes", () => {
  const dir = mkdtempSync(join(tmpdir(), "roblox-mcp-lock-"));
  try {
    const info = writeServerLock(8787, dir);
    assert.ok(info);
    assert.equal(info!.pid, process.pid);
    assert.equal(info!.port, 8787);
    assert.equal(typeof info!.startedAt, "string");
    assert.equal(typeof info!.nonce, "string", "lockfile carries a holder nonce");
    const onDisk = JSON.parse(readFileSync(join(dir, "server.lock"), "utf8"));
    assert.deepEqual(onDisk, info);
    // Explicit identity opts: nonce echoed verbatim, token stored as sha256 only.
    const info2 = writeServerLock(8787, dir, { nonce: "nonce-123", token: "tok-secret" });
    assert.equal(info2!.nonce, "nonce-123");
    assert.match(info2!.tokenHash ?? "", /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(info2).includes("tok-secret"), "raw token is never written to the lockfile");
    removeServerLock(dir);
    assert.equal(existsSync(join(dir, "server.lock")), false);
    removeServerLock(dir); // idempotent, never throws
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("takeover: readServerLock round-trips and tolerates garbage/missing", async () => {
  const { readServerLock, takeoverFromLockHolder } = await import("../dist/bridge.js");
  const dir = mkdtempSync(join(tmpdir(), "roblox-mcp-lock-"));
  try {
    assert.equal(readServerLock(dir), null, "missing lock -> null");
    writeServerLock(8787, dir);
    const info = readServerLock(dir);
    assert.equal(info?.pid, process.pid);
    assert.equal(info?.port, 8787);
    // No lock holder distinct from self -> takeover refuses.
    const refused = await takeoverFromLockHolder(8787, {
      readLock: () => readServerLock(dir),
      killPid: () => { throw new Error("must not kill"); },
      probe: async () => ({ ok: true, port: 8787 }),
      sleep: async () => undefined,
      waitMs: 50,
    });
    assert.equal(refused, false, "own pid in lock -> no takeover");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("takeover: proven lock holder (pid + nonce match) is killed; resolves true once port frees", async () => {
  const { takeoverFromLockHolder } = await import("../dist/bridge.js");
  const killed: number[] = [];
  let probes = 0;
  const holderHealth = { ok: true, port: 8787, pid: 424242, lockNonce: "nonce-1" };
  const ok = await takeoverFromLockHolder(8787, {
    readLock: () => ({ pid: 424242, port: 8787, startedAt: "", nonce: "nonce-1" }),
    killPid: (pid) => { killed.push(pid); },
    probe: async () => { probes += 1; return probes >= 3 ? null : holderHealth; },
    sleep: async () => undefined,
    waitMs: 5000,
  });
  assert.equal(ok, true);
  assert.deepEqual(killed, [424242]);
  // Port never frees -> false after deadline.
  const never = await takeoverFromLockHolder(8787, {
    readLock: () => ({ pid: 424242, port: 8787, startedAt: "", nonce: "nonce-1" }),
    killPid: () => undefined,
    probe: async () => holderHealth,
    sleep: async () => undefined,
    waitMs: 30,
  });
  assert.equal(never, false);
  // No lock at all -> false immediately.
  const noLock = await takeoverFromLockHolder(8787, {
    readLock: () => null,
    killPid: () => { throw new Error("must not kill"); },
    probe: async () => null,
    sleep: async () => undefined,
  });
  assert.equal(noLock, false);
});

test("takeover hardening: unauthenticated / identity-mismatched probes NEVER kill the holder", async () => {
  const { takeoverFromLockHolder, lockHolderIdentityMatches } = await import("../dist/bridge.js");
  const lock = { pid: 424242, port: 8787, startedAt: "", nonce: "nonce-1", tokenHash: "abc123" };
  // Unauthenticated duplicate: probe gets no authenticated health (401 -> null) -> refuse, no kill.
  const unauth = await takeoverFromLockHolder(8787, {
    readLock: () => lock,
    killPid: () => { throw new Error("must not kill unauthenticated"); },
    probe: async () => null,
    sleep: async () => undefined,
    waitMs: 50,
  });
  assert.equal(unauth, false, "unauthenticated duplicate exits cleanly instead of killing the holder");
  // Nonce mismatch (a different bridge holds the port than the lock claims) -> refuse.
  const nonceMismatch = await takeoverFromLockHolder(8787, {
    readLock: () => lock,
    killPid: () => { throw new Error("must not kill on nonce mismatch"); },
    probe: async () => ({ ok: true, port: 8787, pid: 424242, lockNonce: "other-nonce", tokenHash: "abc123" }),
    sleep: async () => undefined,
    waitMs: 50,
  });
  assert.equal(nonceMismatch, false);
  // Pid mismatch -> refuse.
  const pidMismatch = await takeoverFromLockHolder(8787, {
    readLock: () => lock,
    killPid: () => { throw new Error("must not kill on pid mismatch"); },
    probe: async () => ({ ok: true, port: 8787, pid: 999999, lockNonce: "nonce-1", tokenHash: "abc123" }),
    sleep: async () => undefined,
    waitMs: 50,
  });
  assert.equal(pidMismatch, false);
  // Identity matcher unit checks.
  assert.equal(lockHolderIdentityMatches(lock, { ok: true, port: 8787, pid: 424242, lockNonce: "nonce-1", tokenHash: "abc123" }), true);
  assert.equal(lockHolderIdentityMatches(lock, { ok: true, port: 8787, pid: 424242, lockNonce: "x", tokenHash: "abc123" }), false);
  assert.equal(lockHolderIdentityMatches(lock, { ok: true, port: 8787, pid: 424242 }), false, "identity-bearing lock + identity-less health does not prove");
  assert.equal(lockHolderIdentityMatches(lock, null), false);
});
