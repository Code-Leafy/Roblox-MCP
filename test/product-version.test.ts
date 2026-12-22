// Guards the product version duplicated in package.json, the MCP server
// identity and the shim client identity: bump them together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const VERSION_LITERAL = /version: "([^"]+)"/g;

function versionLiterals(file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  return [...text.matchAll(VERSION_LITERAL)].map((m) => m[1] as string);
}

test("package.json version matches the server and shim identities", () => {
  for (const file of ["src/server.ts", "src/multi/mcpShim.ts"]) {
    const found = versionLiterals(file);
    assert.ok(found.length > 0, `${file} must declare a version literal`);
    for (const v of found) assert.equal(v, pkg.version, `${file} version ${v} != package.json ${pkg.version}`);
  }
});
