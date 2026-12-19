// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Error hints: map common Luau / Roblox runtime error messages to a short,
// actionable hint for an LLM repairing code. Pure and defensive.

export interface ErrorHint {
  category: string;
  hint: string;
}

interface HintRule {
  category: string;
  pattern: RegExp;
  hint: string;
}

// Ordered from most specific to most general; first match wins.
const RULES: HintRule[] = [
  {
    category: "nil-index",
    pattern: /attempt to index (?:a )?nil\b/i,
    hint: "Guard the value with an existence check (such as FindFirstChild or a nil test) before indexing it, and make sure the object is assigned on every code path.",
  },
  {
    category: "nil-index",
    pattern: /attempt to index (?:global|local|upvalue|field|function|method) ['"][^'"]+['"] \(a nil value\)/i,
    hint: "Check why the named value is nil at that line: assign it first, use FindFirstChild for instances, or require the module before indexing it.",
  },
  {
    category: "nil-call",
    pattern: /attempt to call (?:a )?nil\b/i,
    hint: "Verify the function or method exists on the object with the right capitalization and is assigned before calling it.",
  },
  {
    category: "nil-call",
    pattern: /attempt to call (?:global|local|upvalue|field|function|method) ['"][^'"]+['"] \(a nil value\)/i,
    hint: "Verify the named function is defined and required before the call, and guard against a nil lookup result.",
  },
  {
    category: "nil-arithmetic",
    pattern: /attempt to perform arithmetic (?:\([^)]*\) )?on (?:a )?nil\b/i,
    hint: "Initialize the numeric variable before the arithmetic and convert inputs with tonumber, checking for nil, so nil never reaches the operator.",
  },
  {
    category: "arithmetic-type",
    pattern: /attempt to perform arithmetic/i,
    hint: "Convert both operands to numbers with tonumber and confirm neither result is nil before doing arithmetic.",
  },
  {
    category: "syntax-unclosed-block",
    pattern: /expected ['"`]?end['"`]?/i,
    hint: "Find the unclosed function, if, for, while, or do block before the reported line and add its matching end.",
  },
  {
    category: "syntax-unclosed-brace",
    pattern: /expected ['"`]?\}/i,
    hint: "Find the unclosed table constructor or block brace before the reported line and add the missing closing brace.",
  },
  {
    category: "syntax-incomplete",
    pattern: /incomplete statement near/i,
    hint: "Complete the expression flagged near the reported token and check the preceding line for a missing operator, parenthesis, or keyword.",
  },
  {
    category: "datatype-mismatch",
    pattern: /invalid argument #\d+[\s\S]*?(?:expected|got)/i,
    hint: "Pass the type the function documents at that argument position, converting explicitly with tonumber or tostring and checking the argument count.",
  },
  {
    category: "datatype-mismatch",
    pattern: /invalid argument #\d+/i,
    hint: "Inspect the argument at the reported position and pass a value of the type the function expects.",
  },
  {
    category: "missing-argument",
    pattern: /\bmissing argument\b/i,
    hint: "Supply the omitted argument at the reported position or update the function definition and every call site so their parameter counts match.",
  },
  {
    category: "compare-nil",
    pattern: /attempt to compare nil with/i,
    hint: "Check the value for nil before comparing and default it, or coerce both sides to the same type, so neither operand is nil.",
  },
  {
    category: "compare-nil",
    pattern: /attempt to compare \S+ with nil\b/i,
    hint: "Guard the nil operand before the comparison and convert both sides to the same comparable type.",
  },
  {
    category: "bad-argument-string",
    pattern: /bad argument #\d+[\s\S]*?\(string expected, got nil\)/i,
    hint: "Pass a string instance name (never nil) to WaitForChild or FindFirstChild, and check the name is non-empty and the parent exists before the call.",
  },
  {
    category: "infinite-yield",
    pattern: /infinite yield possible/i,
    hint: "Pass an explicit timeout as the second argument to WaitForChild (or poll FindFirstChild in a bounded loop) and verify the instance path exists on both server and client.",
  },
  {
    category: "invalid-member",
    pattern: /is not a valid member of/i,
    hint: "Check the member name's spelling and capitalization for that class, and use FindFirstChild or an IsA check before accessing members that may not exist.",
  },
  {
    category: "invalid-cast",
    pattern: /unable to cast value/i,
    hint: "Pass a real Instance (not a string name or nil) to the API expecting an Object and verify its class with IsA before casting.",
  },
  {
    category: "stack-overflow",
    pattern: /stack overflow|too many nested|maximum recursion/i,
    hint: "Find the recursive function or cyclic event connection that calls itself without a base case and add a termination condition or convert it to a loop.",
  },
];

export function hintForError(message: unknown): ErrorHint | null {
  if (typeof message !== "string") return null;
  const text = message.trim();
  if (text.length === 0) return null;
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return { category: rule.category, hint: rule.hint };
  }
  return null;
}
