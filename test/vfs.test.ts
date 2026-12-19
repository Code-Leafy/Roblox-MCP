// Tests for src/host/vfs.ts (sandboxed virtual FS).
// Run: npm run build && node --experimental-strip-types --test test/vfs.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { VirtualFS, VfsError } from "../dist/host/vfs.js";
import type { VfsErrorCode } from "../dist/host/vfs.js";

async function makeVfs(t: { after(fn: () => Promise<void>): void }, opts?: { maxFileBytes?: number; maxListEntries?: number; maxPathLen?: number }): Promise<{ vfs: VirtualFS; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "vfs-test-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return { vfs: new VirtualFS(root, opts), root };
}

async function rejectsCode(promise: Promise<unknown>, code: VfsErrorCode): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof VfsError, `expected VfsError, got ${String(err)}`);
    assert.equal((err as VfsError).code, code);
    return true;
  });
}

test("round-trip write/read/append, parents auto-created", async (t) => {
  const { vfs } = await makeVfs(t);
  await vfs.writefile("a/b/hello.txt", "hello");
  assert.equal(await vfs.readfile("a/b/hello.txt"), "hello");
  await vfs.appendfile("a/b/hello.txt", " world");
  assert.equal(await vfs.readfile("a/b/hello.txt"), "hello world");
  await vfs.writefile("a/b/hello.txt", "reset");
  assert.equal(await vfs.readfile("a/b/hello.txt"), "reset");
  // appendfile creates a missing file (executor semantics)
  await vfs.appendfile("fresh.txt", "new");
  assert.equal(await vfs.readfile("fresh.txt"), "new");
  // backslash separators normalize like POSIX
  assert.equal(await vfs.readfile("a\\b\\hello.txt"), "reset");
  // in-sandbox dotdot that stays inside normalizes away
  assert.equal(await vfs.readfile("a/../fresh.txt"), "new");
});

test("isfile/isfolder: missing -> false, never throws", async (t) => {
  const { vfs } = await makeVfs(t);
  await vfs.writefile("dir/file.txt", "x");
  assert.equal(await vfs.isfile("dir/file.txt"), true);
  assert.equal(await vfs.isfolder("dir/file.txt"), false);
  assert.equal(await vfs.isfolder("dir"), true);
  assert.equal(await vfs.isfile("dir"), false);
  assert.equal(await vfs.isfile("missing.txt"), false);
  assert.equal(await vfs.isfolder("missing-dir"), false);
  assert.equal(await vfs.isfile("missing/deep.txt"), false);
});

test("listfiles: nested, sorted, relative; caps; typed errors", async (t) => {
  const { vfs } = await makeVfs(t);
  await vfs.writefile("root/b.txt", "1");
  await vfs.writefile("root/sub/a.txt", "2");
  await vfs.writefile("root/sub/deep/c.txt", "3");
  assert.deepEqual(await vfs.listfiles("root"), [
    "root/b.txt",
    "root/sub",
    "root/sub/a.txt",
    "root/sub/deep",
    "root/sub/deep/c.txt",
  ]);
  assert.deepEqual(await vfs.listfiles(), (await vfs.listfiles("")).sort());
  await rejectsCode(vfs.listfiles("nope"), "not_found");
  await rejectsCode(vfs.listfiles("root/b.txt"), "not_dir");

  const capped = await makeVfs(t, { maxListEntries: 2 });
  await capped.vfs.writefile("x/1.txt", "1");
  await capped.vfs.writefile("x/2.txt", "2");
  await capped.vfs.writefile("x/3.txt", "3");
  const listed = await capped.vfs.listfiles("x");
  assert.equal(listed.length, 2);
  assert.deepEqual(listed, [...listed].sort());
});

test("traversal + absolute + drive + null byte all rejected, nothing escapes", async (t) => {
  const { vfs, root } = await makeVfs(t);
  const attempts = [
    "../escape.txt",
    "a/../../escape.txt",
    "/abs.txt",
    "C:/windows/evil.txt",
    "C:\\evil.txt",
    "\\\\server\\share\\evil.txt",
    "..\\escape.txt",
    "bad\0name.txt",
    "a/b/../../..//escape.txt",
  ];
  for (const p of attempts) {
    await rejectsCode(vfs.writefile(p, "evil"), p.includes("\0") ? "invalid_path" : (p.includes("..") && !p.startsWith("/") && !/^[a-zA-Z]:/.test(p) && !p.startsWith("\\") ? "traversal" : "invalid_path"));
    await rejectsCode(vfs.readfile(p), p.includes("\0") ? "invalid_path" : (p.includes("..") && !p.startsWith("/") && !/^[a-zA-Z]:/.test(p) && !p.startsWith("\\") ? "traversal" : "invalid_path"));
  }
  await rejectsCode(vfs.isfile("../escape.txt"), "traversal");
  await rejectsCode(vfs.writefile("", "x"), "invalid_path");
  await rejectsCode(vfs.readfile("."), "invalid_path");
  // nothing landed outside the root
  await assert.rejects(vfs.readfile("../escape.txt"));
  assert.equal(await vfs.isfile("escape.txt"), false);
  assert.ok(root.length > 0);
});

test("symlink escape rejected (skipped gracefully if symlink creation is denied)", async (t) => {
  const { vfs, root } = await makeVfs(t);
  const outside = await mkdtemp(path.join(tmpdir(), "vfs-outside-"));
  t.after(async () => { await rm(outside, { recursive: true, force: true }); });
  await writeFile(path.join(outside, "secret.txt"), "secret", "utf8");
  let linked = true;
  try {
    await symlink(outside, path.join(root, "linkdir"), "dir");
    await symlink(path.join(outside, "secret.txt"), path.join(root, "linkfile.txt"), "file");
  } catch (err) {
    linked = false;
    t.diagnostic(`symlink creation not permitted on this host (${String(err)}); symlink-escape assertions skipped`);
  }
  if (!linked) { t.skip("symlink creation not permitted on this host (EPERM on win32)"); return; }
  await rejectsCode(vfs.readfile("linkdir/secret.txt"), "traversal");
  await rejectsCode(vfs.readfile("linkfile.txt"), "traversal");
  await rejectsCode(vfs.writefile("linkdir/new.txt", "evil"), "traversal");
  await rejectsCode(vfs.writefile("linkfile.txt", "evil"), "traversal");
  await rejectsCode(vfs.isfile("linkfile.txt"), "traversal");
  await rejectsCode(vfs.listfiles("linkdir"), "traversal");
  // escaping symlinks are skipped in listings, not followed
  assert.deepEqual(await vfs.listfiles(""), []);
});

test("size caps: oversize write/append/read rejected, append rolls forward only", async (t) => {
  const { vfs } = await makeVfs(t, { maxFileBytes: 10 });
  await rejectsCode(vfs.writefile("big.txt", "0123456789X"), "too_large");
  assert.equal(await vfs.isfile("big.txt"), false);
  await vfs.writefile("ok.txt", "0123456789");
  await rejectsCode(vfs.appendfile("ok.txt", "X"), "too_large");
  assert.equal(await vfs.readfile("ok.txt"), "0123456789");
  // multi-byte unicode counts bytes, not chars
  await rejectsCode(vfs.writefile("u.txt", "日本語日本"), "too_large"); // 15 bytes
  // a pre-existing oversize file (planted directly) cannot be read back
  const big = await makeVfs(t, { maxFileBytes: 4 });
  await mkdir(path.join(big.root, "d"), { recursive: true });
  await writeFile(path.join(big.root, "d", "planted.txt"), "123456789", "utf8");
  await rejectsCode(big.vfs.readfile("d/planted.txt"), "too_large");
});

test("makefolder/delfile/delfolder semantics + typed errors", async (t) => {
  const { vfs } = await makeVfs(t);
  await vfs.makefolder("a/b/c");
  assert.equal(await vfs.isfolder("a/b/c"), true);
  await vfs.makefolder("a/b/c"); // idempotent
  await rejectsCode(vfs.readfile("a/b/c"), "is_dir");
  await rejectsCode(vfs.writefile("a/b/c", "x"), "is_dir");
  await rejectsCode(vfs.readfile("missing.txt"), "not_found");
  await rejectsCode(vfs.delfile("missing.txt"), "not_found");
  await rejectsCode(vfs.delfile("a/b"), "is_dir");
  await rejectsCode(vfs.delfolder("missing-dir"), "not_found");
  await rejectsCode(vfs.makefolder("a/b/c/../../../../escape"), "traversal");

  await vfs.writefile("a/b/c/f.txt", "x");
  await rejectsCode(vfs.delfolder("a/b", { recursive: false }), "io");
  await vfs.delfolder("a/b"); // recursive by default (executor semantics)
  assert.equal(await vfs.isfolder("a/b"), false);

  await vfs.writefile("gone.txt", "x");
  await vfs.delfile("gone.txt");
  assert.equal(await vfs.isfile("gone.txt"), false);
  await rejectsCode(vfs.delfolder(""), "invalid_path");
  await rejectsCode(vfs.delfolder("."), "invalid_path");
});

test("unicode filenames round-trip", async (t) => {
  const { vfs } = await makeVfs(t);
  const name = "日本語/ไฟล์-🚀.txt";
  await vfs.writefile(name, "contenu ✓");
  assert.equal(await vfs.readfile(name), "contenu ✓");
  assert.equal(await vfs.isfile(name), true);
  assert.ok((await vfs.listfiles("日本語")).includes(name));
});

test("constructor validation + maxPathLen", async (t) => {
  assert.throws(() => new VirtualFS(""), (e: unknown) => e instanceof VfsError && (e as VfsError).code === "invalid_path");
  assert.throws(() => new VirtualFS("/tmp/x", { maxFileBytes: 0 }), (e: unknown) => e instanceof VfsError);
  const { vfs } = await makeVfs(t, { maxPathLen: 8 });
  await rejectsCode(vfs.writefile("way-too-long-name.txt", "x"), "invalid_path");
  await vfs.writefile("short.tx", "x");
});
