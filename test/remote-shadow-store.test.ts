// Tests for src/multi/remoteShadow.ts (RemoteShadowStore): entry-shape
// normalization, query filters (path/class/client/sinceId/limit), per-remote
// and global ring eviction, args truncation markers, stats counters, clear
// one/all, deterministic monotonic ids.
// Run: npm run build && node --experimental-strip-types --test test/remote-shadow-store.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RemoteShadowStore,
  DEFAULT_PER_REMOTE_CAP,
  DEFAULT_GLOBAL_CAP,
  DEFAULT_MAX_ARG_BYTES,
  DEFAULT_REMOTE_CLASS,
} from "../dist/multi/remoteShadow.js";
import type {
  ShadowEventInput,
  ShadowQueryFilter,
  StoredEvent,
  TruncatedArgsMarker,
} from "../dist/multi/remoteShadow.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ids(events: StoredEvent[]): number[] {
  return events.map((e) => e.id);
}

// ===========================================================================
// Empty store + shape
// ===========================================================================

test("shadow store: empty store queries return [] and zeroed stats", () => {
  const store = new RemoteShadowStore();
  assert.deepEqual(store.query(), []);
  assert.deepEqual(store.query({}), []);
  assert.deepEqual(store.query({ remotePath: "ReplicatedStorage.Remotes.Nope" }), []);
  assert.deepEqual(store.query({ sinceId: 0 }), []);
  assert.deepEqual(store.query({ limit: 10 }), []);
  assert.deepEqual(store.snapshot(), []);
  assert.equal(store.size, 0);

  const stats = store.stats();
  assert.deepEqual(stats, { total: 0, dropped: 0, truncated: 0, byRemote: {}, byClass: {} });
  assert.deepEqual(Object.keys(stats).sort(), ["byClass", "byRemote", "dropped", "total", "truncated"]);

  assert.equal(store.clear(), 0);
  assert.equal(store.clear("ReplicatedStorage.Remotes.Nope"), 0);
  assert.deepEqual(store.stats(), { total: 0, dropped: 0, truncated: 0, byRemote: {}, byClass: {} });
});

// ===========================================================================
// record: normalization + ids
// ===========================================================================

test("shadow store: record normalizes the loader entry shape and assigns deterministic ids", () => {
  const store = new RemoteShadowStore();

  // full documented shape
  const e1 = store.record({
    remotePath: "ReplicatedStorage.Remotes.Fire",
    remoteClass: "RemoteEvent",
    direction: "in",
    args: [{ kind: "hit", damage: 10 }, "hello", 3],
    gameTime: 12.5,
    clientKey: "Solara#1",
  });
  assert.equal(e1.id, 1);
  assert.equal(e1.receivedAtSeq, 1);
  assert.equal(e1.remotePath, "ReplicatedStorage.Remotes.Fire");
  assert.equal(e1.remoteClass, "RemoteEvent");
  assert.equal(e1.direction, "in");
  assert.deepEqual(e1.args, [{ kind: "hit", damage: 10 }, "hello", 3]);
  assert.equal(e1.truncated, false);
  assert.equal(e1.gameTime, 12.5);
  assert.equal(e1.clientKey, "Solara#1");
  assert.deepEqual(Object.keys(e1).sort(), [
    "args",
    "clientKey",
    "direction",
    "gameTime",
    "id",
    "receivedAtSeq",
    "remoteClass",
    "remotePath",
    "truncated",
  ]);

  // minimal shape: only remotePath -> defaults, optional keys absent (not undefined)
  const e2 = store.record({ remotePath: "ReplicatedStorage.Remotes.Min" });
  assert.equal(e2.id, 2);
  assert.equal(e2.receivedAtSeq, 2);
  assert.equal(e2.remoteClass, DEFAULT_REMOTE_CLASS);
  assert.equal(e2.remoteClass, "Unknown");
  assert.equal(e2.direction, "in");
  assert.deepEqual(e2.args, []);
  assert.equal(e2.truncated, false);
  assert.equal("gameTime" in e2, false);
  assert.equal("clientKey" in e2, false);
  assert.deepEqual(Object.keys(e2).sort(), [
    "args",
    "direction",
    "id",
    "receivedAtSeq",
    "remoteClass",
    "remotePath",
    "truncated",
  ]);

  // defensive aliases (shadow_events-style entries) + unknown fields ignored
  const e3 = store.record({
    path: "ReplicatedStorage.Bindables.Click",
    class: "BindableEvent",
    transport: "out",
    when: 99,
    client: "Solara#2",
    args: ["a"],
    someUnknownLoaderField: { nested: true },
  } as unknown as ShadowEventInput);
  assert.equal(e3.id, 3);
  assert.equal(e3.remotePath, "ReplicatedStorage.Bindables.Click");
  assert.equal(e3.remoteClass, "BindableEvent");
  assert.equal(e3.direction, "out");
  assert.equal(e3.gameTime, 99);
  assert.equal(e3.clientKey, "Solara#2");
  assert.deepEqual(e3.args, ["a"]);
  assert.equal("someUnknownLoaderField" in e3, false);

  // odd values are coerced defensively, never thrown
  const e4 = store.record({
    remotePath: "R.Single",
    args: { a: 1 },
    direction: "sideways",
    remoteClass: "",
    gameTime: NaN,
    clientKey: "",
  } as unknown as ShadowEventInput);
  assert.equal(e4.id, 4);
  assert.deepEqual(e4.args, [{ a: 1 }], "non-array args are wrapped into a single-element list");
  assert.equal(e4.direction, "in");
  assert.equal(e4.remoteClass, "Unknown");
  assert.equal("gameTime" in e4, false);
  assert.equal("clientKey" in e4, false);

  // input args array is copied, not shared with the store
  const sharedArgs = [1];
  const e5 = store.record({ remotePath: "R.Copy", args: sharedArgs });
  sharedArgs.push(2);
  assert.deepEqual(e5.args, [1]);
  assert.deepEqual(store.query({ remotePath: "R.Copy" })[0].args, [1]);

  // loader-side truncated flag is carried through and counted
  const e6 = store.record({ remotePath: "R.Pre", args: ["x"], truncated: true });
  assert.equal(e6.id, 6);
  assert.equal(e6.truncated, true);
  assert.deepEqual(e6.args, ["x"]);
  assert.equal(store.stats().truncated, 1);

  // invalid events throw TypeError and do not consume an id
  for (const bad of [null, undefined, 42, "x", [], {}]) {
    assert.throws(() => store.record(bad as unknown as ShadowEventInput), TypeError, `bad event ${String(bad)}`);
  }
  assert.throws(() => store.record({ remotePath: "" }), TypeError);
  assert.throws(() => store.record({ remotePath: 5 } as unknown as ShadowEventInput), TypeError);
  assert.throws(() => store.record({ path: null } as unknown as ShadowEventInput), TypeError);

  const e7 = store.record({ remotePath: "R.After" });
  assert.equal(e7.id, 7, "rejected records must not consume ids");

  // snapshot is oldest-first with strictly increasing ids
  const all = store.snapshot();
  assert.deepEqual(ids(all), [1, 2, 3, 4, 5, 6, 7]);
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i].id > all[i - 1].id);
    assert.equal(all[i].receivedAtSeq, all[i].id);
  }
  assert.equal(store.size, 7);
  assert.equal(store.stats().total, 7);
});

test("shadow store: ids are deterministic (same input -> same ids in a fresh store)", () => {
  const a = new RemoteShadowStore();
  const b = new RemoteShadowStore();
  for (let i = 0; i < 5; i++) {
    assert.equal(a.record({ remotePath: "R", args: [i] }).id, i + 1);
  }
  for (let i = 0; i < 5; i++) {
    const e = b.record({ remotePath: "R", args: [i] });
    assert.equal(e.id, i + 1);
    assert.equal(e.receivedAtSeq, i + 1);
  }
  assert.deepEqual(ids(a.snapshot()), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(b.snapshot()), [1, 2, 3, 4, 5]);
});

// ===========================================================================
// query filters
// ===========================================================================

test("shadow store: query filters by remotePath, className, clientKey, sinceId (exclusive) and limit", () => {
  const store = new RemoteShadowStore({ perRemoteCap: 100, globalCap: 100 });
  const ATTACK = "ReplicatedStorage.Remotes.Attack";
  const CHAT = "ReplicatedStorage.Remotes.Chat";
  const CLICK = "ReplicatedStorage.Bindables.Click";
  const UNRELIABLE = "ReplicatedStorage.Remotes.Unreliable";

  store.record({ remotePath: ATTACK, remoteClass: "RemoteEvent", args: ["attack"], clientKey: "c1" }); // 1
  store.record({ remotePath: ATTACK, remoteClass: "RemoteEvent", args: ["attack"], clientKey: "c2" }); // 2
  store.record({ remotePath: CHAT, remoteClass: "RemoteEvent", args: ["chat"], clientKey: "c1" }); // 3
  store.record({ remotePath: ATTACK, remoteClass: "UnreliableRemoteEvent", args: ["attack"], clientKey: "c1" }); // 4
  store.record({ remotePath: CLICK, remoteClass: "BindableEvent", args: ["click"] }); // 5
  store.record({ remotePath: CHAT, remoteClass: "RemoteEvent", args: ["chat"], clientKey: "c2" }); // 6
  store.record({ remotePath: UNRELIABLE, remoteClass: "UnreliableRemoteEvent", args: ["u"], clientKey: "c1" }); // 7

  // no filter: all, oldest-first
  assert.deepEqual(ids(store.query()), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query(undefined)), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query(null as unknown as ShadowQueryFilter)), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.snapshot()), [1, 2, 3, 4, 5, 6, 7]);

  // remotePath
  assert.deepEqual(ids(store.query({ remotePath: ATTACK })), [1, 2, 4]);
  assert.deepEqual(ids(store.query({ remotePath: CHAT })), [3, 6]);
  assert.deepEqual(ids(store.query({ remotePath: CLICK })), [5]);
  assert.deepEqual(ids(store.query({ remotePath: "nope" })), []);

  // className (matches event.remoteClass)
  assert.deepEqual(ids(store.query({ className: "RemoteEvent" })), [1, 2, 3, 6]);
  assert.deepEqual(ids(store.query({ className: "UnreliableRemoteEvent" })), [4, 7]);
  assert.deepEqual(ids(store.query({ className: "BindableEvent" })), [5]);
  assert.deepEqual(ids(store.query({ className: "RemoteFunction" })), []);

  // clientKey (events with no clientKey never match a clientKey filter)
  assert.deepEqual(ids(store.query({ clientKey: "c1" })), [1, 3, 4, 7]);
  assert.deepEqual(ids(store.query({ clientKey: "c2" })), [2, 6]);
  assert.deepEqual(ids(store.query({ clientKey: "c3" })), []);
  assert.equal(store.query({ clientKey: "c1" }).length, 4);

  // sinceId is exclusive
  assert.deepEqual(ids(store.query({ sinceId: 0 })), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ sinceId: 3 })), [4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ sinceId: 6 })), [7]);
  assert.deepEqual(ids(store.query({ sinceId: 7 })), []);
  assert.deepEqual(ids(store.query({ sinceId: -5 })), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ sinceId: 100 })), []);

  // limit
  assert.deepEqual(ids(store.query({ limit: 2 })), [1, 2]);
  assert.deepEqual(ids(store.query({ limit: 1 })), [1]);
  assert.deepEqual(ids(store.query({ limit: 100 })), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ limit: 0 })), []);
  assert.deepEqual(ids(store.query({ limit: -3 })), []);
  assert.deepEqual(ids(store.query({ limit: 2.9 })), [1, 2], "limit is floored");

  // combined filters
  assert.deepEqual(ids(store.query({ remotePath: ATTACK, sinceId: 1 })), [2, 4]);
  assert.deepEqual(ids(store.query({ remotePath: ATTACK, sinceId: 1, limit: 1 })), [2]);
  assert.deepEqual(ids(store.query({ className: "RemoteEvent", clientKey: "c1", sinceId: 2 })), [3]);
  assert.deepEqual(ids(store.query({ className: "RemoteEvent", clientKey: "c2", limit: 1 })), [2]);

  // unknown / wrong-typed filter fields are ignored
  assert.deepEqual(ids(store.query({ path: ATTACK } as unknown as ShadowQueryFilter)), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ remoteClass: "RemoteEvent" } as unknown as ShadowQueryFilter)), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(ids(store.query({ remotePath: 123, limit: "2", sinceId: "x" } as unknown as ShadowQueryFilter)), [
    1, 2, 3, 4, 5, 6, 7,
  ]);
  assert.throws(() => store.query([] as unknown as ShadowQueryFilter), TypeError);
  assert.throws(() => store.query("x" as unknown as ShadowQueryFilter), TypeError);

  // query returns copies: mutating results never touches the store
  const q = store.query({ remotePath: ATTACK });
  assert.deepEqual(ids(q), [1, 2, 4]);
  q[0].remotePath = "HACKED";
  q[0].args.push("mutated");
  q.length = 0;
  const q2 = store.query({ remotePath: ATTACK });
  assert.deepEqual(ids(q2), [1, 2, 4]);
  assert.equal(q2[0].remotePath, ATTACK);
  assert.deepEqual(q2[0].args, ["attack"]);
  assert.equal(store.query({ remotePath: "HACKED" }).length, 0);
});

// ===========================================================================
// ring eviction
// ===========================================================================

test("shadow store: per-remote ring eviction keeps the newest perRemoteCap events", () => {
  const store = new RemoteShadowStore({ perRemoteCap: 3, globalCap: 100 });
  for (const n of [1, 2, 3, 4, 5]) store.record({ remotePath: "A", args: [n] });
  store.record({ remotePath: "B", args: ["b1"] });
  store.record({ remotePath: "B", args: ["b2"] });

  assert.deepEqual(store.query({ remotePath: "A" }).map((e) => e.args[0]), [3, 4, 5]);
  assert.deepEqual(ids(store.query({ remotePath: "A" })), [3, 4, 5]);
  assert.deepEqual(store.query({ remotePath: "B" }).map((e) => e.args[0]), ["b1", "b2"]);
  assert.deepEqual(ids(store.query()), [3, 4, 5, 6, 7]);
  assert.deepEqual(store.stats(), {
    total: 5,
    dropped: 2,
    truncated: 0,
    byRemote: { A: 3, B: 2 },
    byClass: { Unknown: 5 },
  });
  assert.equal(store.size, 5);

  // only the overflowing remote evicts
  store.record({ remotePath: "A", args: [6] });
  assert.deepEqual(store.query({ remotePath: "A" }).map((e) => e.args[0]), [4, 5, 6]);
  assert.deepEqual(store.query({ remotePath: "B" }).map((e) => e.args[0]), ["b1", "b2"]);
  assert.equal(store.stats().dropped, 3);
  assert.equal(store.stats().total, 5);

  // perRemoteCap 1: each remote keeps only its newest event
  const one = new RemoteShadowStore({ perRemoteCap: 1, globalCap: 10 });
  one.record({ remotePath: "A", args: [1] });
  one.record({ remotePath: "A", args: [2] });
  one.record({ remotePath: "B", args: [3] });
  assert.deepEqual(ids(one.query()), [2, 3]);
  assert.equal(one.stats().dropped, 1);
  assert.deepEqual(one.stats().byRemote, { A: 1, B: 1 });

  // default perRemoteCap (200) keeps the newest 200 for one hot remote
  assert.equal(DEFAULT_PER_REMOTE_CAP, 200);
  const def = new RemoteShadowStore();
  const total = DEFAULT_PER_REMOTE_CAP + 5;
  for (let i = 1; i <= total; i++) def.record({ remotePath: "Hot", args: [i] });
  assert.equal(def.stats().total, DEFAULT_PER_REMOTE_CAP);
  assert.equal(def.stats().dropped, 5);
  assert.equal(def.stats().byRemote["Hot"], DEFAULT_PER_REMOTE_CAP);
  assert.equal(def.query({ remotePath: "Hot", limit: 1 })[0].id, 6, "oldest retained event is id 6");
  assert.equal(def.query({ remotePath: "Hot", limit: 1 })[0].args[0], 6);
  assert.equal(def.snapshot().length, DEFAULT_PER_REMOTE_CAP);
});

test("shadow store: global cap evicts the oldest events overall and keeps per-remote views in sync", () => {
  const store = new RemoteShadowStore({ perRemoteCap: 10, globalCap: 4 });
  const A = "ReplicatedStorage.Remotes.A";
  const B = "ReplicatedStorage.Bindables.B";

  store.record({ remotePath: A, remoteClass: "RemoteEvent", args: ["a1"] }); // 1
  store.record({ remotePath: A, remoteClass: "RemoteEvent", args: ["a2"] }); // 2
  store.record({ remotePath: B, remoteClass: "BindableEvent", args: ["b1"] }); // 3
  store.record({ remotePath: B, remoteClass: "BindableEvent", args: ["b2"] }); // 4
  assert.deepEqual(ids(store.snapshot()), [1, 2, 3, 4]);
  assert.equal(store.stats().dropped, 0);

  store.record({ remotePath: A, remoteClass: "RemoteEvent", args: ["a3"] }); // 5 -> evicts id 1
  assert.deepEqual(ids(store.snapshot()), [2, 3, 4, 5]);
  assert.deepEqual(ids(store.query({ remotePath: A })), [2, 5]);
  assert.deepEqual(ids(store.query({ remotePath: B })), [3, 4]);
  assert.deepEqual(store.stats(), {
    total: 4,
    dropped: 1,
    truncated: 0,
    byRemote: { [A]: 2, [B]: 2 },
    byClass: { RemoteEvent: 2, BindableEvent: 2 },
  });

  store.record({ remotePath: B, remoteClass: "BindableEvent", args: ["b3"] }); // 6 -> evicts id 2
  assert.deepEqual(ids(store.snapshot()), [3, 4, 5, 6]);
  assert.deepEqual(ids(store.query({ remotePath: A })), [5]);
  assert.deepEqual(ids(store.query({ remotePath: B })), [3, 4, 6]);
  assert.equal(store.stats().dropped, 2);
  assert.equal(store.stats().total, 4);
  assert.deepEqual(store.stats().byRemote, { [A]: 1, [B]: 3 });

  store.record({ remotePath: A, remoteClass: "RemoteEvent", args: ["a4"] }); // 7 -> evicts id 3
  store.record({ remotePath: A, remoteClass: "RemoteEvent", args: ["a5"] }); // 8 -> evicts id 4
  assert.deepEqual(ids(store.snapshot()), [5, 6, 7, 8]);
  assert.deepEqual(ids(store.query({ remotePath: A })), [5, 7, 8]);
  assert.deepEqual(ids(store.query({ remotePath: B })), [6]);
  assert.deepEqual(store.stats().byRemote, { [A]: 3, [B]: 1 });
  assert.equal(store.stats().dropped, 4);
  assert.equal(store.stats().dropped, 8 - store.stats().total, "dropped == recorded - retained");

  // globalCap 1: every new event evicts the previous one, even across remotes
  const tiny = new RemoteShadowStore({ globalCap: 1 });
  tiny.record({ remotePath: "A", args: [1] });
  tiny.record({ remotePath: "B", args: [2] });
  assert.deepEqual(ids(tiny.snapshot()), [2]);
  assert.equal(tiny.stats().dropped, 1);
  assert.deepEqual(tiny.stats().byRemote, { B: 1 });
  assert.deepEqual(tiny.query({ remotePath: "A" }), []);
  assert.equal(tiny.query({ remotePath: "B" }).length, 1);

  // default globalCap (10000) with a per-remote cap that does not interfere
  assert.equal(DEFAULT_GLOBAL_CAP, 10000);
  const wide = new RemoteShadowStore({ perRemoteCap: DEFAULT_GLOBAL_CAP + 100 });
  for (let i = 1; i <= DEFAULT_GLOBAL_CAP + 5; i++) wide.record({ remotePath: "R", args: [i] });
  assert.equal(wide.size, DEFAULT_GLOBAL_CAP);
  assert.equal(wide.stats().dropped, 5);
  assert.equal(wide.query({ remotePath: "R", limit: 1 })[0].id, 6);
});

// ===========================================================================
// args truncation
// ===========================================================================

test("shadow store: oversize args become a bounded truncated marker and flag/count", () => {
  const store = new RemoteShadowStore({ maxArgBytes: 64, perRemoteCap: 100, globalCap: 100 });

  // small args pass through untouched
  const small = store.record({ remotePath: "R", args: ["ok"] });
  assert.equal(small.truncated, false);
  assert.deepEqual(small.args, ["ok"]);
  assert.equal(store.stats().truncated, 0);

  // exact boundary: JSON.stringify(["a".repeat(60)]) is 64 chars -> not truncated
  const exactStr = "a".repeat(60);
  const exactJson = JSON.stringify([exactStr]);
  assert.equal(exactJson.length, 64);
  const exact = store.record({ remotePath: "R", args: [exactStr] });
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.args, [exactStr]);

  // one char over budget -> replaced by the marker
  const overStr = "a".repeat(61);
  const overJson = JSON.stringify([overStr]);
  assert.equal(overJson.length, 65);
  const over = store.record({ remotePath: "R", args: [overStr] });
  assert.equal(over.truncated, true);
  assert.equal(over.args.length, 1);
  assert.deepEqual(over.args[0], {
    truncated: true,
    estimatedBytes: 65,
    preview: overJson.slice(0, 64),
    reason: "oversize",
  });
  const marker = over.args[0] as TruncatedArgsMarker;
  assert.equal(marker.preview.length, 64);
  assert.ok(JSON.stringify(over.args).length < 64 + 160, "stored marker payload stays bounded");
  assert.equal(store.stats().truncated, 1);
  assert.equal(store.stats().total, 3);

  // the truncated event is still queryable and counted per remote
  const q = store.query({ remotePath: "R" });
  assert.equal(q.length, 3);
  assert.equal(q[2].truncated, true);
  assert.equal(q[2].id, over.id);
  assert.equal(q[2].args[0] && (q[2].args[0] as TruncatedArgsMarker).truncated, true);
  assert.equal(store.stats().byRemote["R"], 3);

  // loader-side truncated:true with args within budget: flag kept, args preserved, counted
  const pre = store.record({ remotePath: "R", args: ["x"], truncated: true });
  assert.equal(pre.truncated, true);
  assert.deepEqual(pre.args, ["x"]);
  assert.equal(store.stats().truncated, 2);

  // loader-side truncated:true AND oversize: marker wins
  const preBig = store.record({ remotePath: "R", args: ["y".repeat(200)], truncated: true });
  assert.equal(preBig.truncated, true);
  assert.equal(preBig.args.length, 1);
  assert.equal((preBig.args[0] as TruncatedArgsMarker).reason, "oversize");
  assert.equal(store.stats().truncated, 3);

  // unserializable args (cycle) never throw: become an unserializable marker
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic["self"] = cyclic;
  const unser = store.record({ remotePath: "R", args: [cyclic] });
  assert.equal(unser.truncated, true);
  assert.deepEqual(unser.args, [
    { truncated: true, estimatedBytes: -1, preview: "", reason: "unserializable" },
  ]);
  assert.equal(store.stats().truncated, 4);

  // BigInt cannot be JSON-stringified either
  const big = store.record({ remotePath: "R", args: [10n] });
  assert.equal(big.truncated, true);
  assert.equal((big.args[0] as TruncatedArgsMarker).reason, "unserializable");
  assert.equal(store.stats().truncated, 5);

  // a value whose toJSON throws is also captured, not propagated
  const hostile = {
    toJSON(): unknown {
      throw new Error("boom");
    },
  };
  const hostileRec = store.record({ remotePath: "R", args: [hostile] });
  assert.equal(hostileRec.truncated, true);
  assert.equal((hostileRec.args[0] as TruncatedArgsMarker).reason, "unserializable");
  assert.equal(store.stats().truncated, 6);

  // store remains consistent after all of the above
  assert.equal(store.stats().total, 8);
  assert.equal(store.query().length, 8);
  assert.equal(store.stats().truncated, 6);
});

test("shadow store: default maxArgBytes (16 KiB) truncates oversize args", () => {
  assert.equal(DEFAULT_MAX_ARG_BYTES, 16 * 1024);
  const store = new RemoteShadowStore();
  // JSON of ["z".repeat(N)] is N + 4 chars
  const under = store.record({ remotePath: "D", args: ["z".repeat(DEFAULT_MAX_ARG_BYTES - 10)] });
  assert.equal(under.truncated, false);
  assert.equal(under.args[0], "z".repeat(DEFAULT_MAX_ARG_BYTES - 10));

  const overDef = store.record({ remotePath: "D", args: ["z".repeat(DEFAULT_MAX_ARG_BYTES)] });
  assert.equal(overDef.truncated, true);
  const marker = overDef.args[0] as TruncatedArgsMarker;
  assert.equal(marker.reason, "oversize");
  assert.equal(marker.estimatedBytes, DEFAULT_MAX_ARG_BYTES + 4);
  assert.equal(marker.preview.length, DEFAULT_MAX_ARG_BYTES);
  assert.ok(JSON.stringify(overDef.args).length < DEFAULT_MAX_ARG_BYTES + 200);
  assert.equal(store.stats().truncated, 1);
  assert.equal(store.stats().total, 2);
});

// ===========================================================================
// stats
// ===========================================================================

test("shadow store: stats aggregates byRemote/byClass and keeps dropped/truncated cumulative across clear", () => {
  const store = new RemoteShadowStore({ perRemoteCap: 5, globalCap: 100, maxArgBytes: 32 });
  const RA = "ReplicatedStorage.Remotes.A";
  const RB = "ReplicatedStorage.Remotes.B";
  const CLICK = "ReplicatedStorage.Bindables.Click";

  store.record({ remotePath: RA, remoteClass: "RemoteEvent", args: [1] }); // 1
  store.record({ remotePath: RA, remoteClass: "RemoteEvent", args: [2] }); // 2
  store.record({ remotePath: CLICK, remoteClass: "BindableEvent", args: [3] }); // 3
  store.record({ remotePath: RB, remoteClass: "UnreliableRemoteEvent", args: ["x".repeat(50)] }); // 4 truncated

  assert.deepEqual(store.stats(), {
    total: 4,
    dropped: 0,
    truncated: 1,
    byRemote: { [RA]: 2, [CLICK]: 1, [RB]: 1 },
    byClass: { RemoteEvent: 2, BindableEvent: 1, UnreliableRemoteEvent: 1 },
  });

  // clear one remote: only its counts change; lifetime counters survive
  assert.equal(store.clear(RA), 2);
  assert.deepEqual(store.stats(), {
    total: 2,
    dropped: 0,
    truncated: 1,
    byRemote: { [CLICK]: 1, [RB]: 1 },
    byClass: { BindableEvent: 1, UnreliableRemoteEvent: 1 },
  });

  // clear all: retained counts reset, lifetime counters survive
  assert.equal(store.clear(), 2);
  assert.deepEqual(store.stats(), { total: 0, dropped: 0, truncated: 1, byRemote: {}, byClass: {} });

  // evictions bump dropped, which also survives clear; truncated and dropped can both count one event
  const evicting = new RemoteShadowStore({ perRemoteCap: 2, globalCap: 100, maxArgBytes: 16 });
  evicting.record({ remotePath: "X", args: ["q".repeat(40)] }); // 1 truncated
  evicting.record({ remotePath: "X", args: [2] }); // 2
  evicting.record({ remotePath: "X", args: [3] }); // 3 -> evicts truncated id 1
  assert.deepEqual(evicting.stats(), {
    total: 2,
    dropped: 1,
    truncated: 1,
    byRemote: { X: 2 },
    byClass: { Unknown: 2 },
  });
  assert.equal(evicting.clear(), 2);
  assert.deepEqual(evicting.stats(), { total: 0, dropped: 1, truncated: 1, byRemote: {}, byClass: {} });
});

// ===========================================================================
// clear + snapshot
// ===========================================================================

test("shadow store: clear(remotePath) removes one remote, clear() empties all, ids are never reused", () => {
  const store = new RemoteShadowStore();
  store.record({ remotePath: "A", args: ["a1"] }); // 1
  store.record({ remotePath: "B", args: ["b1"] }); // 2
  store.record({ remotePath: "A", args: ["a2"] }); // 3
  store.record({ remotePath: "C", args: ["c1"] }); // 4

  assert.equal(store.clear("A"), 2);
  assert.deepEqual(ids(store.query()), [2, 4]);
  assert.deepEqual(store.query({ remotePath: "A" }), []);
  assert.equal(store.stats().total, 2);
  assert.equal(store.stats().byRemote["A"], undefined);

  assert.equal(store.clear("A"), 0, "clearing an already-cleared remote returns 0");
  assert.equal(store.clear("never-seen"), 0);
  assert.equal(store.stats().total, 2, "no-op clears do not touch other remotes");

  // ids are not reused after a per-remote clear
  const next = store.record({ remotePath: "A", args: ["a3"] });
  assert.equal(next.id, 5);
  assert.equal(next.receivedAtSeq, 5);
  assert.deepEqual(ids(store.query({ remotePath: "A" })), [5]);

  // clear() empties everything and returns the number removed
  assert.equal(store.clear(), 3);
  assert.deepEqual(store.snapshot(), []);
  assert.deepEqual(store.query(), []);
  assert.equal(store.size, 0);
  assert.equal(store.clear(), 0, "clear() on an empty store returns 0");
  assert.deepEqual(store.stats().byRemote, {});
  assert.deepEqual(store.stats().byClass, {});

  // ids keep increasing after a full clear
  const afterAll = store.record({ remotePath: "B" });
  assert.equal(afterAll.id, 6);
  assert.equal(afterAll.receivedAtSeq, 6);

  // invalid remotePath arguments
  assert.throws(() => store.clear(""), TypeError);
  assert.throws(() => store.clear(42 as unknown as string), TypeError);
  assert.throws(() => store.clear(null as unknown as string), TypeError);
  assert.equal(store.size, 1, "rejected clear calls changed nothing");
});

test("shadow store: snapshot returns an independent copy bounded by globalCap", () => {
  const store = new RemoteShadowStore({ perRemoteCap: 10, globalCap: 10 });
  for (let i = 1; i <= 4; i++) store.record({ remotePath: `R${i % 2}`, args: [i] });

  const snap = store.snapshot();
  assert.deepEqual(ids(snap), [1, 2, 3, 4]);
  snap[0].remotePath = "MUTATED";
  snap[0].args.push("injected");
  snap.push(snap[0]);
  snap.length = 1;

  const snap2 = store.snapshot();
  assert.deepEqual(ids(snap2), [1, 2, 3, 4]);
  assert.equal(snap2[0].remotePath, "R1");
  assert.deepEqual(snap2[0].args, [1]);
  assert.notEqual(snap2[0], snap[0], "snapshot elements are fresh copies");
  assert.deepEqual(ids(store.query()), [1, 2, 3, 4]);

  // bounded by globalCap
  const bounded = new RemoteShadowStore({ globalCap: 5, perRemoteCap: 10 });
  for (let i = 1; i <= 20; i++) bounded.record({ remotePath: "R", args: [i] });
  const snapB = bounded.snapshot();
  assert.equal(snapB.length, 5);
  assert.deepEqual(ids(snapB), [16, 17, 18, 19, 20]);
  assert.equal(bounded.size, 5);
  assert.equal(bounded.stats().dropped, 15);
});

test("shadow store: restore oversized snapshot evicts oldest-by-id first, returns retained count, counters stay consistent", () => {
  // Regression: restore used to return the pre-eviction count (6) while only
  // 3 events were retained, and inserted in snapshot order (not id order).
  const store = new RemoteShadowStore({ perRemoteCap: 2, globalCap: 3 });
  const ev = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1, remotePath: i < 4 ? "A" : "B", remoteClass: "X", direction: "in" as const, args: [i], truncated: i === 5, receivedAtSeq: i + 1,
  }));
  // Deliberately shuffled: eviction must follow id order, not array order.
  const shuffled = [ev[5]!, ev[0]!, ev[3]!, ev[1]!, ev[4]!, ev[2]!];
  const retained = store.restoreState({ events: shuffled, stats: { dropped: 10, truncated: 7 } });
  assert.equal(retained, 3, "return value is the retained count after caps");
  assert.equal(store.size, 3);
  assert.deepEqual(ids(store.query()), [4, 5, 6]); // per-remote A cap keeps 3,4; global cap drops oldest id 3
  assert.equal(store.stats().dropped, 13, "snapshot dropped (10) + 3 restore evictions");
  assert.equal(store.stats().truncated, 7, "snapshot truncated counter restored verbatim (max with current 0)");

  // Lifetime counters never regress when restoring a smaller-stats snapshot.
  const before = store.stats();
  store.restoreState({ events: [{ id: 50, remotePath: "A", args: [] }], stats: { dropped: 0, truncated: 0 } });
  assert.equal(store.stats().dropped, before.dropped);
  assert.equal(store.stats().truncated, before.truncated);
  assert.equal(store.record({ remotePath: "A" }).id, 51, "id counter advanced past restored max");

  // Bare-array restore (no stats): restored truncated events are counted.
  const bare = new RemoteShadowStore({ perRemoteCap: 10, globalCap: 10 });
  const n = bare.restoreState([
    { id: 1, remotePath: "R", args: [1], truncated: true },
    { id: 2, remotePath: "R", args: [2], truncated: true },
    { id: 3, remotePath: "R", args: [3] },
  ]);
  assert.equal(n, 3);
  assert.equal(bare.stats().truncated, 2);
});

test("shadow store: restore into same caps round-trips retained count and stats", () => {
  const a = new RemoteShadowStore({ perRemoteCap: 2, globalCap: 10 });
  for (let i = 1; i <= 5; i++) a.record({ remotePath: "R", args: [i] });
  const b = new RemoteShadowStore({ perRemoteCap: 2, globalCap: 10 });
  assert.equal(b.restoreState(a.exportState()), 2, "retained == returned when no restore eviction");
  assert.deepEqual(b.query(), a.query());
  assert.deepEqual(b.stats(), a.stats());
});

// ===========================================================================
// options
// ===========================================================================

test("shadow store: option defaults and validation", () => {
  assert.equal(DEFAULT_PER_REMOTE_CAP, 200);
  assert.equal(DEFAULT_GLOBAL_CAP, 10000);
  assert.equal(DEFAULT_MAX_ARG_BYTES, 16 * 1024);
  assert.equal(DEFAULT_REMOTE_CLASS, "Unknown");

  assert.ok(new RemoteShadowStore() instanceof RemoteShadowStore);
  assert.ok(new RemoteShadowStore(undefined) instanceof RemoteShadowStore);
  assert.ok(new RemoteShadowStore({}) instanceof RemoteShadowStore);
  assert.ok(new RemoteShadowStore({ perRemoteCap: undefined, globalCap: undefined, maxArgBytes: undefined }) instanceof RemoteShadowStore);

  for (const key of ["perRemoteCap", "globalCap", "maxArgBytes"]) {
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, "3", null]) {
      assert.throws(
        () => new RemoteShadowStore({ [key]: bad } as unknown as Record<string, number>),
        RangeError,
        `${key}=${String(bad)} must be rejected`,
      );
    }
  }

  for (const bad of [null, [], "x", 5, true]) {
    assert.throws(() => new RemoteShadowStore(bad as unknown as undefined), TypeError, `opts=${String(bad)}`);
  }
});
