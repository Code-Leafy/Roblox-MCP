// Tests for hintForError in dist/analyze/errorHints.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hintForError } from "../dist/analyze/errorHints.js";

const cases: Array<[string, string]> = [
  ["attempt to index nil with 'Parent'", "nil-index"],
  ["attempt to index a nil value", "nil-index"],
  ["Workspace.Part: attempt to index global 'Thing' (a nil value)", "nil-index"],
  ["attempt to call a nil value", "nil-call"],
  ["attempt to call global 'fire' (a nil value)", "nil-call"],
  ["attempt to perform arithmetic on nil", "nil-arithmetic"],
  ["attempt to perform arithmetic (add) on nil", "nil-arithmetic"],
  ["attempt to perform arithmetic (mul) on string", "arithmetic-type"],
  ["Expected 'end' (to close 'function' at line 4)", "syntax-unclosed-block"],
  ["Expected '}', got <eof>", "syntax-unclosed-brace"],
  ["Incomplete statement near ')'", "syntax-incomplete"],
  ["invalid argument #1 to 'random' (number expected, got string)", "datatype-mismatch"],
  ["invalid argument #2", "datatype-mismatch"],
  ["missing argument #2 to 'MakePart'", "missing-argument"],
  ["attempt to compare nil with number", "compare-nil"],
  ["attempt to compare string with nil", "compare-nil"],
  ["bad argument #1 to 'WaitForChild' (string expected, got nil)", "bad-argument-string"],
  ["Infinite yield possible on 'ReplicatedStorage:WaitForChild(\"Thing\")'", "infinite-yield"],
  ["Players.Foo is not a valid member of Players \"Players\"", "invalid-member"],
  ["Players['Nope'] is not a valid member of Players", "invalid-member"],
  ["Unable to cast value to Object", "invalid-cast"],
  ["stack overflow", "stack-overflow"],
  ["too many nested functions", "stack-overflow"],
];

test("hints: each mapped pattern returns its category with a non-empty sentence", () => {
  for (const [message, category] of cases) {
    const res = hintForError(message);
    assert.ok(res, `expected a hint for: ${message}`);
    assert.equal(res.category, category, `category for: ${message}`);
    assert.equal(typeof res.hint, "string");
    assert.ok(res.hint.length > 20, `hint too short for: ${message}`);
    assert.ok(res.hint.endsWith("."), `hint should be one sentence for: ${message}`);
  }
});

test("hints: WaitForChild infinite yield hint mentions timeout", () => {
  const res = hintForError("Infinite yield possible on 'Workspace:WaitForChild(\"Door\")'");
  assert.ok(res);
  assert.match(res.hint, /timeout/i);
});

test("hints: pattern matching is case-insensitive", () => {
  const res = hintForError("ATTEMPT TO INDEX NIL WITH 'X'");
  assert.ok(res);
  assert.equal(res.category, "nil-index");
  assert.equal(hintForError("iNfInItE yIeLd PoSsIbLe oN ...")?.category, "infinite-yield");
  assert.equal(hintForError("EXPECTED 'END'")?.category, "syntax-unclosed-block");
  assert.equal(hintForError("Unable To Cast Value To Object")?.category, "invalid-cast");
});

test("hints: unknown, non-string and empty inputs return null", () => {
  assert.equal(hintForError("something totally unrelated happened"), null);
  assert.equal(hintForError(""), null);
  assert.equal(hintForError("   \n\t "), null);
  assert.equal(hintForError(null), null);
  assert.equal(hintForError(undefined), null);
  assert.equal(hintForError(42), null);
  assert.equal(hintForError({ message: "attempt to index nil" }), null);
  assert.equal(hintForError(["attempt to call a nil value"]), null);
});
