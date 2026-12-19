// Schema learning from spy (client FireServer/InvokeServer) + shadow
// (server->client OnClientEvent) feeds into RemoteShadowStore -> learner.
// Run: npm run build && node --experimental-strip-types --test test/schema-learning.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteShadowStore, directionForMethod } from "../dist/multi/remoteShadow.js";
import { RemoteSchemaLearner, RemoteSchemaStore, DEFAULT_RECENT_CALLS } from "../dist/multi/remoteSchema.js";
import type { RemoteSchema } from "../dist/multi/remoteSchema.js";

function byDir(schemas: RemoteSchema[], path: string, direction: string): RemoteSchema {
  const hit = schemas.find((s) => s.remotePath === path && (s as unknown as { direction?: string }).direction === direction);
  assert.ok(hit, `missing schema ${path} dir=${direction} in ${JSON.stringify(schemas.map((s) => [s.remotePath, (s as unknown as { direction?: string }).direction]))}`);
  return hit;
}

// Loader remote-spy event shape: {remote, method, class, path, args, when}
function spyEvent(method: string, path: string, args: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { remote: path.split(".").pop(), method, class: method === "InvokeServer" ? "RemoteFunction" : "RemoteEvent", path, args, when: "2026-12-18T00:00:00Z", ...extra };
}
// Loader shadow event shape: {remotePath, remoteClass, direction:"in", args, seq,...}
function shadowEvent(path: string, args: unknown[], cls = "RemoteEvent"): Record<string, unknown> {
  return { remotePath: path, remoteClass: cls, direction: "in", args };
}

test("directionForMethod maps spy methods to transport directions", () => {
  assert.equal(directionForMethod("FireServer"), "out");
  assert.equal(directionForMethod("InvokeServer"), "out");
  assert.equal(directionForMethod("FireClient"), "in");
  assert.equal(directionForMethod("InvokeClient"), "in");
  assert.equal(directionForMethod("OnClientEvent"), "in");
  assert.equal(directionForMethod("SomethingElse"), undefined);
  assert.equal(directionForMethod(undefined), undefined);
  assert.equal(directionForMethod(42), undefined);
});

test("spy FireServer/InvokeServer events feed the shadow store and learn real arg shapes (not empty)", () => {
  const store = new RemoteShadowStore();
  const ingested = store.recordMany([
    spyEvent("FireServer", "game.ReplicatedStorage.BuyItem", [1001, "sword"]),
    spyEvent("FireServer", "game.ReplicatedStorage.BuyItem", [1002, "shield", true]),
    spyEvent("InvokeServer", "game.ReplicatedStorage.GetData", ["player1"]),
    null,
    "garbage",
    { args: [1] }, // no path at all -> skipped
  ], { clientKey: "Solara#1" });
  assert.equal(ingested.stored, 3);
  assert.equal(ingested.skipped, 3);
  assert.equal(ingested.firstId, 1);
  assert.equal(ingested.lastId, 3);

  const stored = store.query({ clientKey: "Solara#1" });
  assert.equal(stored.length, 3);
  assert.equal(stored[0]!.direction, "out", "FireServer is client->server");
  assert.equal(stored[0]!.method, "FireServer");
  assert.equal(stored[0]!.remotePath, "game.ReplicatedStorage.BuyItem", "full path wins over bare remote name");
  assert.equal(stored[2]!.method, "InvokeServer");

  const schemas = new RemoteSchemaLearner({ store }).learn();
  const buy = byDir(schemas, "game.ReplicatedStorage.BuyItem", "out");
  assert.equal(buy.samples, 2);
  assert.deepEqual(buy.args.map((a) => a.types), [{ number: 2 }, { string: 2 }, { boolean: 1 }]);
  assert.deepEqual(buy.args.map((a) => a.optional), [false, false, true]);
  assert.deepEqual((buy as unknown as { methods?: string[] }).methods, ["FireServer"]);
  const buyRecent = (buy as unknown as { recentCalls?: Array<{ argTypes: string[]; direction: string; method?: string }> }).recentCalls;
  assert.ok(buyRecent && buyRecent.length === 2, "recentCalls present");
  assert.deepEqual(buyRecent!.map((c) => c.argTypes), [["number", "string"], ["number", "string", "boolean"]]);
  assert.deepEqual(buyRecent!.map((c) => c.direction), ["out", "out"]);
  assert.deepEqual(buyRecent!.map((c) => c.method), ["FireServer", "FireServer"]);

  const get = byDir(schemas, "game.ReplicatedStorage.GetData", "out");
  assert.deepEqual(get.args[0]!.types, { string: 1 });
  assert.deepEqual((get as unknown as { methods?: string[] }).methods, ["InvokeServer"]);
});

test("server->client shadow traffic learns a SEPARATE schema from client->server for the same remote", () => {
  const store = new RemoteShadowStore();
  store.recordMany([
    shadowEvent("game.ReplicatedStorage.Chat", ["hello"]),
    shadowEvent("game.ReplicatedStorage.Chat", ["world"]),
    spyEvent("FireServer", "game.ReplicatedStorage.Chat", ["hello", 7]),
  ]);
  const schemas = new RemoteSchemaLearner({ store }).learn();
  assert.equal(schemas.filter((s) => s.remotePath === "game.ReplicatedStorage.Chat").length, 2);
  const inbound = byDir(schemas, "game.ReplicatedStorage.Chat", "in");
  const outbound = byDir(schemas, "game.ReplicatedStorage.Chat", "out");
  assert.equal(inbound.samples, 2);
  assert.deepEqual(inbound.args.map((a) => a.types), [{ string: 2 }]);
  assert.equal(outbound.samples, 1);
  assert.deepEqual(outbound.args.map((a) => a.types), [{ string: 1 }, { number: 1 }]);
});

test("learner.merge learns directly from raw spy-shaped events (path/remote aliases, method-derived direction)", () => {
  const learner = new RemoteSchemaLearner({ store: { query: () => [] } });
  const schemas = learner.merge([
    spyEvent("FireServer", "game.ReplicatedStorage.Ping", ["a", { __type: "Vector3", X: 1, Y: 2, Z: 3 }]),
    { remote: "OnlyName", method: "InvokeServer", args: [42] },
    { remotePath: "game.ReplicatedStorage.Inbound", direction: "in", args: [true] },
  ] as never);
  const ping = byDir(schemas, "game.ReplicatedStorage.Ping", "out");
  assert.deepEqual(ping.args.map((a) => a.types), [{ string: 1 }, { Vector3: 1 }]);
  const only = byDir(schemas, "OnlyName", "out");
  assert.deepEqual(only.args[0]!.types, { number: 1 });
  const inbound = byDir(schemas, "game.ReplicatedStorage.Inbound", "in");
  assert.equal(inbound.samples, 1);
});

test("recentCalls keeps only the last N observed calls (samples still count all)", () => {
  assert.equal(DEFAULT_RECENT_CALLS, 20);
  const store = new RemoteShadowStore();
  const batch: Record<string, unknown>[] = [];
  for (let i = 0; i < 25; i++) batch.push(spyEvent("FireServer", "game.ReplicatedStorage.Tick", [i]));
  store.recordMany(batch);
  const schemas = new RemoteSchemaLearner({ store }).learn();
  const tick = byDir(schemas, "game.ReplicatedStorage.Tick", "out");
  assert.equal(tick.samples, 25);
  const recent = (tick as unknown as { recentCalls?: Array<{ seq: number; argTypes: string[] }> }).recentCalls!;
  assert.equal(recent.length, 20);
  assert.equal(recent[0]!.seq, 6, "oldest retained recent call is seq 6 (25-20+1)");
  assert.equal(recent[recent.length - 1]!.seq, 25);
  const seqs = recent.map((c) => c.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "ascending seq");

  const small = new RemoteSchemaLearner({ store, maxRecentCalls: 3 }).learn();
  const recent3 = (byDir(small, "game.ReplicatedStorage.Tick", "out") as unknown as { recentCalls?: Array<{ seq: number }> }).recentCalls!;
  assert.deepEqual(recent3.map((c) => c.seq), [23, 24, 25]);

  const off = new RemoteSchemaLearner({ store, maxRecentCalls: 0 }).learn();
  assert.equal((byDir(off, "game.ReplicatedStorage.Tick", "out") as unknown as { recentCalls?: unknown }).recentCalls, undefined);
});

test("shadow store recent(): newest-first with honest totalCount/truncated (no silent cap)", () => {
  const store = new RemoteShadowStore();
  for (let i = 0; i < 5; i++) store.record(spyEvent("FireServer", "game.ReplicatedStorage.R", [i]) as never);
  for (let i = 0; i < 2; i++) store.record(shadowEvent("game.ReplicatedStorage.R", ["s"]) as never);
  const all = store.recent("game.ReplicatedStorage.R");
  assert.equal(all.totalCount, 7);
  assert.equal(all.truncated, false);
  assert.equal(all.events.length, 7);
  assert.equal(all.events[0]!.direction, "in", "newest first");

  const page = store.recent("game.ReplicatedStorage.R", { limit: 3 });
  assert.equal(page.events.length, 3);
  assert.equal(page.totalCount, 7);
  assert.equal(page.truncated, true);
  assert.deepEqual(page.events.map((e) => e.id), [7, 6, 5]);

  const outOnly = store.recent("game.ReplicatedStorage.R", { direction: "out", limit: 2 });
  assert.equal(outOnly.totalCount, 5);
  assert.equal(outOnly.truncated, true);
  assert.ok(outOnly.events.every((e) => e.direction === "out"));

  const missing = store.recent("game.ReplicatedStorage.Nope");
  assert.deepEqual(missing, { events: [], totalCount: 0, truncated: false });
});

test("truncated spy/shadow events do not pollute learned schemas or recentCalls", () => {
  const store = new RemoteShadowStore({ maxArgBytes: 16 });
  store.recordMany([
    spyEvent("FireServer", "game.ReplicatedStorage.Small", ["ok"]),
    spyEvent("FireServer", "game.ReplicatedStorage.Small", ["x".repeat(500)]),
  ]);
  const schemas = new RemoteSchemaLearner({ store }).learn();
  const small = byDir(schemas, "game.ReplicatedStorage.Small", "out");
  assert.equal(small.samples, 1, "oversize event stored truncated is skipped by learner");
  const recent = (small as unknown as { recentCalls?: unknown[] }).recentCalls!;
  assert.equal(recent.length, 1);
});

test("RemoteSchemaStore round-trips direction/methods/recentCalls; old persisted schemas still load", () => {
  const store = new RemoteShadowStore();
  store.recordMany([spyEvent("FireServer", "game.ReplicatedStorage.Buy", [1, "sword"])]);
  const learned = new RemoteSchemaLearner({ store }).learn();
  const mem = new RemoteSchemaStore();
  mem.remember(learned);
  const restored = new RemoteSchemaStore();
  restored.restoreState(mem.exportState());
  const schemas = restored.list();
  assert.equal(schemas.length, 1);
  const s = schemas[0] as unknown as { direction?: string; methods?: string[]; recentCalls?: Array<{ argTypes: string[] }> };
  assert.equal(s.direction, "out");
  assert.deepEqual(s.methods, ["FireServer"]);
  assert.deepEqual(s.recentCalls?.map((c) => c.argTypes), [["number", "string"]]);

  const legacy = new RemoteSchemaStore();
  const n = legacy.restoreState({ schemas: [{ remotePath: "Rep.Old", samples: 2, args: [{ index: 0, types: { string: 2 }, optional: false }] }] });
  assert.equal(n, 1);
  assert.equal(legacy.list()[0]!.remotePath, "Rep.Old");
});

test("recordMany rejects a non-iterable feed loudly instead of silently storing nothing", () => {
  const store = new RemoteShadowStore();
  assert.throws(() => store.recordMany(42 as never), TypeError);
  assert.throws(() => store.recordMany(null as never), TypeError);
  assert.equal(store.size, 0);
});
