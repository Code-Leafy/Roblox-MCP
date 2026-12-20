// Tests for src/host/saveinstanceRetrieve.ts (read-only saveinstance export
// discovery + VFS copy retrieval).
// Run: npm run build && node --experimental-strip-types --test test/saveinstance-retrieve.test.ts
// Imports from dist/ (built output). Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  locateSaveinstanceExport,
  retrieveSaveinstanceExport,
  deriveCandidateDirs,
  SaveinstanceRetrieveError,
  SAVEINSTANCE_DIRS_ENV,
  MAX_LOCATE_RESULTS,
} from "../dist/host/saveinstanceRetrieve.js";
import { VirtualFS } from "../dist/host/vfs.js";

function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "rblx-saveinst-"));
}

function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function makeFile(filePath: string, contents: string, mtimeMs: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents, "utf8");
  const t = new Date(mtimeMs);
  await utimes(filePath, t, t);
}

test("locate: extensions, sinceMs, nameHint, sorting, ageMs and nested files", async () => {
  const dir = await tempDir();
  try {
    const now = 1_800_000_000_000;
    await makeFile(path.join(dir, "old.lua"), "old", now - 100_000);
    await makeFile(path.join(dir, "fresh.rbxmx"), "<roblox/>", now - 1_000);
    await makeFile(path.join(dir, "mid.json"), "{}", now - 50_000);
    await makeFile(path.join(dir, "ignored.exe"), "MZ", now - 500);
    await makeFile(path.join(dir, "nested", "deep", "dump.rbxm"), "binary-ish", now - 2_000);
    await makeFile(path.join(dir, "nested", "notes.txt"), "notes", now - 3_000);

    const all = await locateSaveinstanceExport({
      candidateDirs: [dir],
      env: {},
      now: () => now,
    });
    assert.deepEqual(all.searchedDirs, [path.resolve(dir)]);
    assert.deepEqual(
      all.found.map((f) => path.basename(f.path)),
      ["fresh.rbxmx", "dump.rbxm", "notes.txt", "mid.json", "old.lua"],
      "newest first, extension filter only (.exe excluded)",
    );
    assert.ok(all.found.every((f) => f.ageMs >= 0 && f.ageMs <= 100_000));
    assert.equal(all.found[0]?.ageMs, 1_000);
    assert.equal(all.found[0]?.size, Buffer.byteLength("<roblox/>", "utf8"));

    // sinceMs filters older files.
    const recent = await locateSaveinstanceExport({
      candidateDirs: [dir],
      env: {},
      sinceMs: now - 10_000,
      now: () => now,
    });
    assert.deepEqual(
      recent.found.map((f) => path.basename(f.path)),
      ["fresh.rbxmx", "dump.rbxm", "notes.txt"],
    );

    // nameHint matches a non-standard extension (OR with extensions).
    const hintDir = await tempDir();
    try {
      await makeFile(path.join(hintDir, "place-123-dump.bin"), "bin", now - 1_000);
      await makeFile(path.join(hintDir, "place-123-other.exe"), "MZ", now - 500);
      const hinted = await locateSaveinstanceExport({
        candidateDirs: [hintDir],
        env: {},
        nameHint: "dump",
        now: () => now,
      });
      assert.deepEqual(hinted.found.map((f) => path.basename(f.path)), ["place-123-dump.bin"]);
    } finally {
      await rm(hintDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("locate: missing dirs -> empty found with searchedDirs listed; cap at 10 newest", async () => {
  const missing = path.join(tmpdir(), "rblx-saveinst-definitely-missing-dir");
  const none = await locateSaveinstanceExport({ candidateDirs: [missing], env: {} });
  assert.deepEqual(none.found, []);
  assert.deepEqual(none.searchedDirs, [path.resolve(missing)]);

  const emptyList = await locateSaveinstanceExport({ candidateDirs: [], env: {} });
  assert.deepEqual(emptyList.found, []);
  assert.deepEqual(emptyList.searchedDirs, []);

  const dir = await tempDir();
  try {
    const now = 1_800_000_000_000;
    for (let i = 0; i < 12; i++) {
      await makeFile(path.join(dir, `file-${String(i).padStart(2, "0")}.lua`), `print(${i})`, now - (12 - i) * 1_000);
    }
    const capped = await locateSaveinstanceExport({ candidateDirs: [dir], env: {}, now: () => now });
    assert.equal(capped.found.length, MAX_LOCATE_RESULTS);
    assert.deepEqual(
      capped.found.map((f) => path.basename(f.path)),
      ["file-11.lua", "file-10.lua", "file-09.lua", "file-08.lua", "file-07.lua", "file-06.lua", "file-05.lua", "file-04.lua", "file-03.lua", "file-02.lua"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("B5b: empty existing dir -> locate found [] and retrieve of a missing file is typed not_found (nothing stored, no escape)", async () => {
  // Tier-B/C live: saveinstance_retrieve against an empty isolated dir
  // correctly returned not-found. Pin both layers here: locate finds nothing
  // (the tools handler maps found.length===0 to {ok:false, code:"not_found",
  // searchedDirs}), and a direct retrieve from that empty dir throws the
  // typed SaveinstanceRetrieveError("not_found") without storing anything.
  const dir = await tempDir();
  const vfsRoot = await tempDir();
  try {
    const located = await locateSaveinstanceExport({ candidateDirs: [dir], env: {} });
    assert.deepEqual(located.found, []);
    assert.deepEqual(located.searchedDirs, [path.resolve(dir)]);
    const vfs = new VirtualFS(vfsRoot);
    await assert.rejects(
      retrieveSaveinstanceExport({ path: path.join(dir, "no-export-here.lua") }, { vfsDest: vfs, allowedDirs: [dir] }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "not_found",
    );
    assert.equal(await vfs.isfile("exports/no-export-here.lua"), false, "nothing stored on not_found");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vfsRoot, { recursive: true, force: true });
  }
});

test("locate: path containment rejects files resolving outside the candidate dir", async () => {
  const dir = await tempDir();
  const outside = path.join(tmpdir(), "outside-evil.lua");
  try {
    const file = path.join(dir, "inside.lua");
    await makeFile(file, "print('inside')\n", Date.now());
    await writeFile(outside, "print('outside')\n", "utf8");
    const fsDeps = {
      realpath: async (p: string): Promise<string> => {
        if (p === path.resolve(dir)) return path.resolve(dir);
        if (path.basename(p) === "inside.lua" && p === file) return path.resolve(outside); // simulate escape
        return path.resolve(p);
      },
    };
    const res = await locateSaveinstanceExport({ candidateDirs: [dir], env: {}, fsDeps });
    assert.deepEqual(res.found, [], "escaped realpath must not be returned");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test("locate: env ROBLOX_MCP_SAVEINSTANCE_DIRS override and derived dirs", async () => {
  const dir = await tempDir();
  try {
    await makeFile(path.join(dir, "place.rbxmx"), "<x/>", Date.now());
    const viaEnv = await locateSaveinstanceExport({
      env: { [SAVEINSTANCE_DIRS_ENV]: `${path.join(tmpdir(), "no-such-dir")};${dir}` },
    });
    assert.equal(viaEnv.found.length, 1);
    assert.equal(path.basename(viaEnv.found[0]?.path ?? ""), "place.rbxmx");
    assert.equal(viaEnv.searchedDirs.length, 2);
    assert.ok(viaEnv.searchedDirs.includes(path.resolve(dir)));

    const derived = deriveCandidateDirs(undefined, {
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      APPDATA: "C:\\Users\\u\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\u",
    });
    assert.ok(derived.some((d) => d.endsWith(path.join("Frost", "Workspace"))));
    assert.ok(derived.some((d) => d.endsWith(path.join("Frost", "AutoExecute"))));
    assert.ok(derived.some((d) => d.endsWith(path.join("Frost", "data", "Workspace"))));
    assert.ok(derived.some((d) => d.endsWith(path.join("Frost", "data", "AutoExecute"))));
    assert.ok(derived.some((d) => d.endsWith(path.join("Solara", "workspace"))));
    assert.ok(derived.some((d) => d.endsWith(path.join("Solara", "autoexec"))));
    const solaraOnly = deriveCandidateDirs("solara", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" });
    assert.ok(solaraOnly.length > 0 && solaraOnly.every((d) => d.includes("Solara")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retrieve: round-trip copies export into VFS, source untouched, sha256/size reported", async () => {
  const dir = await tempDir();
  const vfsRoot = await tempDir();
  try {
    const content = "<roblox version=\"4\">export</roblox>\n";
    await makeFile(path.join(dir, "place-dump.rbxmx"), content, Date.now() - 1_000);
    const loc = await locateSaveinstanceExport({ candidateDirs: [dir], env: {} });
    assert.equal(loc.found.length, 1);
    const vfs = new VirtualFS(vfsRoot);
    const result = await retrieveSaveinstanceExport(loc.found[0]!, {
      vfsDest: vfs,
      placeId: "12345",
      allowedDirs: [dir],
    });
    assert.equal(result.storedPath, "exports/12345/place-dump.rbxmx");
    assert.equal(result.artifactPath, result.storedPath, "artifactPath mirrors final stored path");
    assert.equal(result.size, Buffer.byteLength(content, "utf8"));
    assert.equal(result.sha256, sha256Buf(Buffer.from(content, "utf8")));
    assert.equal(await vfs.readfile("exports/12345/place-dump.rbxmx"), content);
    // Source still exists and is unchanged.
    assert.equal(await readFile(path.join(dir, "place-dump.rbxmx"), "utf8"), content);

    // Without placeId: exports/<basename>. Custom destDir honoured.
    const noPlace = await retrieveSaveinstanceExport(loc.found[0]!, { vfsDest: vfs });
    assert.equal(noPlace.storedPath, "exports/place-dump.rbxmx");
    const custom = await retrieveSaveinstanceExport(loc.found[0]!, {
      vfsDest: vfs,
      placeId: "p-2",
      destDir: "dumps",
    });
    assert.equal(custom.storedPath, "dumps/p-2/place-dump.rbxmx");
    assert.equal(await vfs.readfile("dumps/p-2/place-dump.rbxmx"), content);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vfsRoot, { recursive: true, force: true });
  }
});

test("retrieve: cap exceeded, allowedDirs escape and bad args throw typed errors", async () => {
  const dir = await tempDir();
  const vfsRoot = await tempDir();
  try {
    const content = "x".repeat(64);
    const file = path.join(dir, "big.txt");
    await makeFile(file, content, Date.now());
    const vfs = new VirtualFS(vfsRoot);
    await assert.rejects(
      retrieveSaveinstanceExport({ path: file }, { vfsDest: vfs, maxBytes: 32 }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "too_large",
    );
    assert.equal(await vfs.isfile("exports/big.txt"), false, "nothing stored on rejection");

    await assert.rejects(
      retrieveSaveinstanceExport({ path: file }, { vfsDest: vfs, allowedDirs: [path.join(dir, "nope")] }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "path_escape",
    );
    await assert.rejects(
      retrieveSaveinstanceExport({ path: file }, { vfsDest: vfs, placeId: "../evil" }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "invalid_arg",
    );
    await assert.rejects(
      retrieveSaveinstanceExport({ path: file }, { vfsDest: vfs, maxBytes: 0 }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "invalid_arg",
    );
    await assert.rejects(
      retrieveSaveinstanceExport({ path: path.join(dir, "missing.txt") }, { vfsDest: vfs }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "not_found",
    );
    await assert.rejects(
      locateSaveinstanceExport({ candidateDirs: "not-array" as unknown as string[] }),
      (e: unknown) => e instanceof SaveinstanceRetrieveError && e.code === "invalid_arg",
    );

    // Source file survives all failed retrievals untouched.
    const st = await stat(file);
    assert.equal(st.size, 64);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vfsRoot, { recursive: true, force: true });
  }
});

test("retrieve: stored name normalized to final artifact extension (never .partial)", async () => {
  const dir = await tempDir();
  const vfsRoot = await tempDir();
  try {
    const endChunk = Buffer.concat([
      Buffer.from("END\0", "latin1"),
      Buffer.alloc(4),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(9, 0); return b; })(),
      Buffer.alloc(4),
      Buffer.from("</roblox>", "latin1"),
    ]);
    // All bytes < 0x80 so the utf8 makeFile helper writes them byte-identical.
    const content = Buffer.concat([Buffer.from("FAKEBIN", "latin1"), endChunk]).toString("latin1");
    const bytes = Buffer.from(content, "latin1");
    const vfs = new VirtualFS(vfsRoot);

    // *.rbxl.partial stores as *.rbxl (allowPartial: .partial sources are
    // incomplete by R5, and that check is unchanged by the rename).
    await makeFile(path.join(dir, "dump8432.rbxl.partial"), content, Date.now());
    const place = await retrieveSaveinstanceExport(
      { path: path.join(dir, "dump8432.rbxl.partial") },
      { vfsDest: vfs, allowPartial: true },
    );
    assert.equal(place.storedPath, "exports/dump8432.rbxl");
    assert.equal(place.artifactPath, "exports/dump8432.rbxl");
    assert.equal(place.complete, false);
    assert.equal(place.sha256, sha256Buf(bytes), "hash over stored bytes unchanged by renaming");
    assert.equal(await vfs.readfile("exports/dump8432.rbxl"), content);

    // No-extension binary content: sniffed as binary -> .rbxm model default.
    await makeFile(path.join(dir, "rawdump"), content, Date.now());
    const raw = await retrieveSaveinstanceExport({ path: path.join(dir, "rawdump") }, { vfsDest: vfs });
    assert.equal(raw.storedPath, "exports/rawdump.rbxm");
    assert.equal(raw.artifactPath, "exports/rawdump.rbxm");
    assert.equal(raw.complete, true);
    assert.equal(raw.sha256, sha256Buf(bytes));

    // extensionHint (export-record place root) wins when the name has no ext.
    await makeFile(path.join(dir, "hinted"), content, Date.now());
    const hinted = await retrieveSaveinstanceExport(
      { path: path.join(dir, "hinted") },
      { vfsDest: vfs, extensionHint: ".rbxl" },
    );
    assert.equal(hinted.storedPath, "exports/hinted.rbxl");
    assert.equal(hinted.artifactPath, "exports/hinted.rbxl");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vfsRoot, { recursive: true, force: true });
  }
});
