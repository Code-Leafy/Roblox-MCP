// Tests for src/multi/remoteSchema.ts (RemoteSchemaLearner): type distribution
// per argument index, optionality, confidence, smallest sample values, seq
// bounds, truncated-event skipping, deterministic ordering, remote cap,
// defensive inputs, and a real RemoteShadowStore round-trip.
// Run: npm run build && node --experimental-strip-types --test test/remote-schema.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteSchemaLearner, typeNameOf, DEFAULT_MAX_REMOTES, MAX_ARG_SLOTS } from "../dist/multi/remoteSchema.js";
import type { RemoteSchema, ShadowEventLike, RemoteSchemaStoreLike } from "../dist/multi/remoteSchema.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fakeStore(events: ShadowEventLike[]): RemoteSchemaStoreLike {
  return {
    query(filter?: Record<string, unknown>): ShadowEventLike[] {
      const p = filter?.["remotePath"];
      return typeof p === "string" ? events.filter((e) => e.remotePath === p) : events.slice();
    },
  };
}

function learnerFor(events: ShadowEventLike[], opts: { maxRemotes?: number; maxSampleValues?: number } = {}) {
  return new RemoteSchemaLearner({ store: fakeStore(events), ...opts });
}

/** Build events with sequential ids/receivedAtSeq (1-based). */
function seqEvents(list: Array<Partial<ShadowEventLike> & { remotePath: string; args?: unknown[] }>): ShadowEventLike[] {
  return list.map((e, i) => ({
    id: i + 1,
    receivedAtSeq: i + 1,
    remoteClass: "RemoteEvent",
    truncated: false,
    ...e,
  }));
}

function byPath(schemas: RemoteSchema[], path: string): RemoteSchema {
  const hit = schemas.find((s) => s.remotePath === path);
  assert.ok(hit, `missing schema for ${path}`);
  return hit;
}

// ===========================================================================
// Empty / basic shape
// ===========================================================================

test("empty store learns nothing", () => {
  const learner = learnerFor([]);
  assert.deepEqual(learner.learn(), []);
  assert.deepEqual(learner.learn("ReplicatedStorage.Nope"), []);
  assert.deepEqual(learner.merge([]), []);
});

test("zero-arg remote: no args, samples counted, low confidence", () => {
  const events = seqEvents([
    { remotePath: "ReplicatedStorage.Ping", args: [] },
    { remotePath: "ReplicatedStorage.Ping", args: [] },
  ]);
  const schemas = learnerFor(events).learn();
  assert.equal(schemas.length, 1);
  const s = schemas[0]!;
  assert.equal(s.remotePath, "ReplicatedStorage.Ping");
  assert.equal(s.remoteClass, "RemoteEvent");
  assert.equal(s.samples, 2);
  assert.deepEqual(s.args, []);
  assert.equal(s.confidence, "low");
  assert.equal(s.firstSeenSeq, 1);
  assert.equal(s.lastSeenSeq, 2);
});

// ===========================================================================
// Type distribution + optionality
// ===========================================================================

test("type names per index from stored args", () => {
  const s = typeNameOf({ __type: "Vector3", X: 1, Y: 2, Z: 3 });
  assert.equal(s, "Vector3");
  assert.equal(typeNameOf("x"), "string");
  assert.equal(typeNameOf(42), "number");
  assert.equal(typeNameOf(true), "boolean");
  assert.equal(typeNameOf({ a: 1 }), "table");
  assert.equal(typeNameOf([1, 2]), "array");
  assert.equal(typeNameOf(null), "nil");
  assert.equal(typeNameOf(undefined), "nil");
  assert.equal(typeNameOf(() => 0), "function");
});

test("types histogram and optional indexes", () => {
  const events = seqEvents([
    { remotePath: "Rep.Buy", args: [1, "sword", { __type: "Vector3" }] },
    { remotePath: "Rep.Buy", args: ["gems", "shield"] },
    { remotePath: "Rep.Buy", args: [2, "shield", { __type: "Vector3" }, true] },
  ]);
  const s = byPath(learnerFor(events).learn(), "Rep.Buy");
  assert.equal(s.samples, 3);
  assert.equal(s.args.length, 4);

  const [a0, a1, a2, a3] = s.args;
  assert.deepEqual(a0!.types, { number: 2, string: 1 });
  assert.equal(a0!.optional, false);
  assert.deepEqual(a1!.types, { string: 3 });
  assert.equal(a1!.optional, false);
  // index 2 present in 2 of 3 samples -> optional
  assert.deepEqual(a2!.types, { Vector3: 2 });
  assert.equal(a2!.optional, true);
  // index 3 present in 1 of 3 samples -> optional
  assert.deepEqual(a3!.types, { boolean: 1 });
  assert.equal(a3!.optional, true);
  assert.deepEqual(
    s.args.map((a) => a.index),
    [0, 1, 2, 3],
  );
});

test("type keys are sorted ascending", () => {
  const events = seqEvents([
    { remotePath: "Rep.Sorted", args: [true] },
    { remotePath: "Rep.Sorted", args: [1] },
    { remotePath: "Rep.Sorted", args: ["s"] },
    { remotePath: "Rep.Sorted", args: [null] },
  ]);
  const s = byPath(learnerFor(events).learn(), "Rep.Sorted");
  assert.deepEqual(Object.keys(s.args[0]!.types), ["boolean", "nil", "number", "string"]);
  assert.deepEqual(s.args[0]!.types, { boolean: 1, nil: 1, number: 1, string: 1 });
});

// ===========================================================================
// Confidence
// ===========================================================================

test("confidence thresholds: <3 low, >=3 medium, >=10 high", () => {
  const mk = (n: number) =>
    seqEvents(Array.from({ length: n }, () => ({ remotePath: "Rep.Conf", args: [1] })));
  assert.equal(byPath(learnerFor(mk(1)).learn(), "Rep.Conf").confidence, "low");
  assert.equal(byPath(learnerFor(mk(2)).learn(), "Rep.Conf").confidence, "low");
  assert.equal(byPath(learnerFor(mk(3)).learn(), "Rep.Conf").confidence, "medium");
  assert.equal(byPath(learnerFor(mk(9)).learn(), "Rep.Conf").confidence, "medium");
  assert.equal(byPath(learnerFor(mk(10)).learn(), "Rep.Conf").confidence, "high");
  assert.equal(byPath(learnerFor(mk(25)).learn(), "Rep.Conf").confidence, "high");
});

// ===========================================================================
// Sample values
// ===========================================================================

test("sampleValues keeps at most 3 smallest serialized values", () => {
  const events = seqEvents([
    { remotePath: "Rep.S", args: ["aaaaaaaaaaaaaaaaaaaa"] },
    { remotePath: "Rep.S", args: ["bb"] },
    { remotePath: "Rep.S", args: ["ccc"] },
    { remotePath: "Rep.S", args: ["dddd"] },
    { remotePath: "Rep.S", args: ["bb"] }, // duplicate serialized form
    { remotePath: "Rep.S", args: ["eeeeeeeeeeeeeeee"] },
  ]);
  const s = byPath(learnerFor(events).learn(), "Rep.S");
  assert.equal(s.samples, 6);
  // JSON forms: "\"bb\"" (4), "\"ccc\"" (5), "\"dddd\"" (6) are the smallest 3.
  assert.deepEqual(s.args[0]!.sampleValues, ["bb", "ccc", "dddd"]);
});

test("maxSampleValues option is honoured", () => {
  const events = seqEvents([
    { remotePath: "Rep.S2", args: [1] },
    { remotePath: "Rep.S2", args: [22] },
    { remotePath: "Rep.S2", args: [333] },
  ]);
  const s = byPath(learnerFor(events, { maxSampleValues: 2 }).learn(), "Rep.S2");
  assert.deepEqual(s.args[0]!.sampleValues, [1, 22]);
});

// ===========================================================================
// Sequence bounds + class
// ===========================================================================

test("firstSeenSeq/lastSeenSeq use receivedAtSeq, then id, then arrival order", () => {
  const events: ShadowEventLike[] = [
    { remotePath: "Rep.Seq", receivedAtSeq: 7, id: 2, args: [1] },
    { remotePath: "Rep.Seq", receivedAtSeq: 3, id: 9, args: [1] },
    { remotePath: "Rep.Seq", id: 20, args: [1] },
    { remotePath: "Rep.Seq", args: [1] },
  ];
  const s = byPath(learnerFor(events).learn(), "Rep.Seq");
  assert.equal(s.samples, 4);
  assert.equal(s.firstSeenSeq, 3);
  assert.equal(s.lastSeenSeq, 20);
});

test("remoteClass is the most recent non-empty class, Unknown when absent", () => {
  const events: ShadowEventLike[] = [
    { remotePath: "Rep.C", receivedAtSeq: 1, remoteClass: "RemoteEvent", args: [] },
    { remotePath: "Rep.C", receivedAtSeq: 2, remoteClass: "RemoteFunction", args: [] },
    { remotePath: "Rep.C", receivedAtSeq: 3, remoteClass: "", args: [] },
  ];
  assert.equal(byPath(learnerFor(events).learn(), "Rep.C").remoteClass, "RemoteFunction");
  const bare = learnerFor([{ remotePath: "Rep.NoClass", args: [] }]).learn();
  assert.equal(bare[0]!.remoteClass, "Unknown");
});

// ===========================================================================
// Truncated + malformed events
// ===========================================================================

test("truncated events are skipped: no sample, no optionality evidence", () => {
  const events: ShadowEventLike[] = [
    { remotePath: "Rep.T", receivedAtSeq: 1, args: [1, 2], truncated: false },
    { remotePath: "Rep.T", receivedAtSeq: 2, args: [{ truncated: true, reason: "oversize", estimatedBytes: 99, preview: "[" }], truncated: true },
  ];
  const s = byPath(learnerFor(events).learn(), "Rep.T");
  assert.equal(s.samples, 1);
  assert.equal(s.args.length, 2);
  assert.equal(s.args[0]!.optional, false);
  assert.equal(s.args[1]!.optional, false);
  assert.equal(s.confidence, "low");
  // seq bounds still reflect what was actually used (the skipped event does not widen them)
  assert.equal(s.firstSeenSeq, 1);
  assert.equal(s.lastSeenSeq, 1);
});

test("malformed events and non-array store replies", () => {
  const events: unknown[] = [
    null,
    "nope",
    42,
    { args: [1] }, // no remotePath
    { remotePath: "", args: [1] },
    { remotePath: "Rep.Ok", args: "scalar" }, // non-array args -> treated as one arg
  ];
  const learner = new RemoteSchemaLearner({ store: { query: () => events } });
  const out = learner.learn();
  assert.equal(out.length, 1);
  assert.equal(out[0]!.remotePath, "Rep.Ok");
  assert.deepEqual(out[0]!.args[0]!.types, { string: 1 });

  const bad = new RemoteSchemaLearner({ store: { query: () => "not-an-array" } });
  assert.throws(() => bad.learn(), TypeError);
});

test("constructor and argument validation", () => {
  assert.throws(() => new RemoteSchemaLearner(undefined as unknown as { store: RemoteSchemaStoreLike }), TypeError);
  assert.throws(() => new RemoteSchemaLearner({ store: {} as unknown as RemoteSchemaStoreLike }), TypeError);
  const learner = learnerFor([]);
  assert.throws(() => learner.learn(""), TypeError);
  assert.throws(() => learner.learn(123 as unknown as string), TypeError);
  assert.throws(() => learner.merge(null as unknown as ShadowEventLike[]), TypeError);
  assert.throws(() => learner.merge(5 as unknown as ShadowEventLike[]), TypeError);
  assert.throws(() => new RemoteSchemaLearner({ store: fakeStore([]), maxRemotes: 0 }), RangeError);
  assert.throws(() => new RemoteSchemaLearner({ store: fakeStore([]), maxRemotes: 1.5 }), RangeError);
});

// ===========================================================================
// Determinism, filtering, caps
// ===========================================================================

test("merge is deterministic and order-independent", () => {
  const events = seqEvents([
    { remotePath: "B.Remote", args: [1, { __type: "Vector3" }, "hello"] },
    { remotePath: "A.Remote", args: ["x"] },
    { remotePath: "B.Remote", args: ["s", { __type: "Vector3" }] },
    { remotePath: "A.Remote", args: ["xy", true] },
  ]);
  const learner = learnerFor(events);
  const forward = learner.merge(events);
  const reversed = learner.merge(events.slice().reverse());
  assert.deepEqual(forward, reversed);
  // output ordered by remotePath ascending
  assert.deepEqual(
    forward.map((s) => s.remotePath),
    ["A.Remote", "B.Remote"],
  );
  // calling merge twice does not accumulate state
  assert.deepEqual(learner.merge(events), forward);
});

test("learn(remotePath) filters to one remote", () => {
  const events = seqEvents([
    { remotePath: "Rep.One", args: [1] },
    { remotePath: "Rep.Two", args: ["s"] },
  ]);
  const learner = learnerFor(events);
  const one = learner.learn("Rep.One");
  assert.equal(one.length, 1);
  assert.equal(one[0]!.remotePath, "Rep.One");
  assert.deepEqual(learner.learn("Rep.Missing"), []);
});

test("default cap keeps the 500 most recently seen remotes, sorted by path", () => {
  const events = seqEvents(
    Array.from({ length: 600 }, (_, i) => ({
      remotePath: `Rep.R${String(i).padStart(4, "0")}`,
      args: [i],
    })),
  );
  const out = learnerFor(events).learn();
  assert.equal(DEFAULT_MAX_REMOTES, 500);
  assert.equal(out.length, 500);
  assert.equal(out[0]!.remotePath, "Rep.R0100");
  assert.equal(out[out.length - 1]!.remotePath, "Rep.R0599");
  assert.equal(out.some((s) => s.remotePath === "Rep.R0000"), false);
  assert.equal(out[0]!.lastSeenSeq, 101);
  const paths = out.map((s) => s.remotePath);
  assert.deepEqual(paths, [...paths].sort());
});

test("maxRemotes option is honoured", () => {
  const events = seqEvents([
    { remotePath: "Rep.Old", args: [] },
    { remotePath: "Rep.Mid", args: [] },
    { remotePath: "Rep.New", args: [] },
  ]);
  const out = learnerFor(events, { maxRemotes: 2 }).learn();
  assert.deepEqual(
    out.map((s) => s.remotePath),
    ["Rep.Mid", "Rep.New"],
  );
});

test("argument slots beyond MAX_ARG_SLOTS are ignored", () => {
  const huge = Array.from({ length: MAX_ARG_SLOTS + 10 }, (_, i) => i);
  const events = seqEvents([{ remotePath: "Rep.Huge", args: huge }]);
  const s = byPath(learnerFor(events).learn(), "Rep.Huge");
  assert.equal(s.args.length, MAX_ARG_SLOTS);
  assert.equal(s.args[s.args.length - 1]!.index, MAX_ARG_SLOTS - 1);
});

// ===========================================================================
// Real RemoteShadowStore integration
// ===========================================================================

test("learns from a real RemoteShadowStore", () => {
  const store = new RemoteShadowStore();
  store.record({ remotePath: "ReplicatedStorage.Remotes.Buy", remoteClass: "RemoteFunction", args: [1001, "sword"] });
  store.record({ remotePath: "ReplicatedStorage.Remotes.Buy", remoteClass: "RemoteFunction", args: [1002, "shield", true] });
  store.record({ remotePath: "ReplicatedStorage.Remotes.Play", remoteClass: "RemoteEvent", args: [] });
  const learner = new RemoteSchemaLearner({ store });
  const schemas = learner.learn();
  assert.equal(schemas.length, 2);
  const buy = byPath(schemas, "ReplicatedStorage.Remotes.Buy");
  assert.equal(buy.remoteClass, "RemoteFunction");
  assert.equal(buy.samples, 2);
  assert.equal(buy.confidence, "low");
  assert.deepEqual(buy.args[0]!.types, { number: 2 });
  assert.equal(buy.args[0]!.optional, false);
  assert.equal(buy.args[1]!.optional, false);
  assert.equal(buy.args[2]!.optional, true);
  assert.deepEqual(buy.args[2]!.types, { boolean: 1 });
  assert.equal(buy.firstSeenSeq, 1);
  assert.equal(buy.lastSeenSeq, 2);

  const play = byPath(schemas, "ReplicatedStorage.Remotes.Play");
  assert.deepEqual(play.args, []);
  assert.equal(play.samples, 1);

  // filtered learn through the real store
  const onlyBuy = learner.learn("ReplicatedStorage.Remotes.Buy");
  assert.equal(onlyBuy.length, 1);
  // store args were capped into a marker -> event skipped entirely
  const small = new RemoteShadowStore({ maxArgBytes: 8 });
  small.record({ remotePath: "Rep.Big", args: ["x".repeat(200)] });
  assert.deepEqual(new RemoteSchemaLearner({ store: small }).learn(), []);
});
