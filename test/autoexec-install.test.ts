// Tests for src/host/autoexecInstall.ts: win32-only detection (non-win32 ->
// unsupported_platform), env-only candidate discovery (no invented research
// paths), ~/%VAR% expansion, inference/ignore rules, dedupe/sort, and the
// confirmed+backup installer (refusal without confirmed, backup naming,
// idempotent reinstall, never-deletes invariant, typed errors).
// All paths are temp dirs or injected fakes - no real executor folder is
// read or written.
// Run: npm run build && node --experimental-strip-types --test test/autoexec-install.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectAutoexecTargets,
  installAutoexec,
  parseAutoexecDirEnv,
  isAutoexecError,
  AutoexecError,
  RESEARCHED_AUTOEXEC_TARGETS,
  AUTOEXEC_DIRS_ENV,
  LOADER_FILE_NAME,
} from "../dist/host/autoexecInstall.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function tmpDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "roblox-autoexec-"));
}

const HOMEDIR = "C:\\Users\\FakeUser";

// ===========================================================================
// Honesty invariant
// ===========================================================================

test("no researched on-disk autoexec paths are shipped", () => {
  assert.equal(Array.isArray(RESEARCHED_AUTOEXEC_TARGETS), true);
  assert.equal(RESEARCHED_AUTOEXEC_TARGETS.length, 0);
  // Without env configuration the honest answer is empty, not a guessed path.
  const targets = detectAutoexecTargets({ platform: "win32", env: {}, homeDir: HOMEDIR });
  assert.deepEqual(targets, []);
});

// ===========================================================================
// Platform gate
// ===========================================================================

test("non-win32 platforms raise unsupported_platform", () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    try {
      detectAutoexecTargets({ platform, env: { [AUTOEXEC_DIRS_ENV]: "solara:C:\\x\\autoexec" }, homeDir: HOMEDIR });
      assert.fail(`expected throw on ${platform}`);
    } catch (err) {
      assert.ok(err instanceof AutoexecError);
      assert.ok(isAutoexecError(err));
      assert.equal(err.code, "unsupported_platform");
      assert.match(err.message, /unsupported_platform/);
      assert.equal((err.details as { platform: string }).platform, platform);
    }
  }
});

// ===========================================================================
// Env parsing
// ===========================================================================

test("env override with executor prefix yields targets and existence", async () => {
  const dir = await tmpDir();
  const existing = path.join(dir, "autoexec");
  const missing = path.join(dir, "does-not-exist");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(existing, { recursive: true });
  const env = { [AUTOEXEC_DIRS_ENV]: `solara:${existing};frost:${missing}` };
  const targets = detectAutoexecTargets({ platform: "win32", env, homeDir: HOMEDIR });
  assert.equal(targets.length, 2);
  const frosta = targets.find((t) => t.executor === "frost");
  const solara = targets.find((t) => t.executor === "solara");
  assert.ok(solara && frosta);
  assert.equal(solara.exists, true);
  assert.equal(solara.source, "env");
  assert.equal(solara.dir, path.normalize(existing));
  assert.equal(frosta.exists, false);
  assert.equal(frosta.source, "env");
  // sorted by executor then dir: frost before solara
  assert.deepEqual(
    targets.map((t) => t.executor),
    ["frost", "solara"],
  );
});

test("executor is inferred from the path text when unprefixed", () => {
  const env = {
    [AUTOEXEC_DIRS_ENV]: "C:\\Users\\FakeUser\\AppData\\Local\\Solara\\autoexec\nC:\\Program\\Frost\\AutoExecute",
  };
  const targets = detectAutoexecTargets({ platform: "win32", env, homeDir: HOMEDIR, existsSync: () => false });
  assert.deepEqual(
    targets.map((t) => [t.executor, t.dir]),
    [
      ["frost", "C:\\Program\\Frost\\AutoExecute"],
      ["solara", "C:\\Users\\FakeUser\\AppData\\Local\\Solara\\autoexec"],
    ],
  );
});

test("~ and %VAR%/$VAR expand from injected homeDir/env", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\FakeUser\\AppData\\Local",
    [AUTOEXEC_DIRS_ENV]: "solara:~\\autoexec;frost:%LOCALAPPDATA%\\Frost\\AutoExecute;solara:${BASE}\\Solara\\autoexec",
    BASE: "D:\\Tools",
  };
  const parsed = parseAutoexecDirEnv(env[AUTOEXEC_DIRS_ENV], { homeDir: HOMEDIR, env });
  assert.deepEqual(parsed.targets, [
    { executor: "frost", dir: "C:\\Users\\FakeUser\\AppData\\Local\\Frost\\AutoExecute" },
    { executor: "solara", dir: "C:\\Users\\FakeUser\\autoexec" },
    { executor: "solara", dir: "D:\\Tools\\Solara\\autoexec" },
  ]);
  assert.deepEqual(parsed.ignored, []);
});

test("unrecognized or relative entries are ignored and reported, never turned into targets", () => {
  const raw = "C:\\Unknown\\folder; relative\\Solara\\autoexec ; solara:relative2;";
  const parsed = parseAutoexecDirEnv(raw, { homeDir: HOMEDIR, env: {} });
  assert.deepEqual(parsed.targets, []);
  assert.deepEqual(
    parsed.ignored.map((i) => i.reason),
    ["unrecognized_executor", "not_absolute", "not_absolute"],
  );
  // Same through detect: empty, not guessed.
  const targets = detectAutoexecTargets({
    platform: "win32",
    env: { [AUTOEXEC_DIRS_ENV]: raw },
    homeDir: HOMEDIR,
    existsSync: () => false,
  });
  assert.deepEqual(targets, []);
});

test("dedupe is case-insensitive and empty env yields nothing", () => {
  const parsed = parseAutoexecDirEnv("solara:C:\\A\\autoexec;solara:c:\\a\\autoexec;frost:C:\\B\\AutoExecute", {
    homeDir: HOMEDIR,
    env: {},
  });
  assert.equal(parsed.targets.length, 2);
  assert.equal(parsed.targets[0]!.executor, "frost");
  assert.equal(parsed.targets[1]!.dir, "C:\\A\\autoexec");
  assert.deepEqual(parseAutoexecDirEnv(undefined, { homeDir: HOMEDIR }), { targets: [], ignored: [] });
  assert.deepEqual(parseAutoexecDirEnv("   ;  ", { homeDir: HOMEDIR }), { targets: [], ignored: [] });
});

test("existsSync seam is used", () => {
  const seen: string[] = [];
  const targets = detectAutoexecTargets({
    platform: "win32",
    env: { [AUTOEXEC_DIRS_ENV]: "solara:C:\\A\\autoexec" },
    homeDir: HOMEDIR,
    existsSync: (p: string) => {
      seen.push(p);
      return p === "C:\\A\\autoexec";
    },
  });
  assert.deepEqual(seen, ["C:\\A\\autoexec"]);
  assert.equal(targets[0]!.exists, true);
});

// ===========================================================================
// installAutoexec
// ===========================================================================

test("install refuses unless confirmed === true and creates nothing", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  for (const confirmed of [undefined, false, "true" as unknown as boolean, 1 as unknown as boolean]) {
    await assert.rejects(
      () => installAutoexec({ targetDir, confirmed, loaderSource: "-- loader\n" }),
      (err: unknown) => {
        assert.ok(err instanceof AutoexecError);
        assert.equal(err.code, "confirmation_required");
        return true;
      },
    );
  }
  assert.deepEqual(await readdir(dir), []);
});

test("install writes roblox-mcp-loader.lua, creating the folder", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "nested", "autoexec");
  const source = "-- roblox-mcp loader\nprint('hi')\n";
  const res = await installAutoexec({ targetDir, confirmed: true, loaderSource: source });
  assert.equal(res.path, path.join(path.normalize(targetDir), LOADER_FILE_NAME));
  assert.equal(res.bytes, Buffer.byteLength(source, "utf8"));
  assert.equal(res.created, true);
  assert.equal(res.backupCreated, false);
  assert.equal(res.backupPath, undefined);
  assert.equal(await readFile(res.path, "utf8"), source);
  assert.deepEqual(await readdir(path.normalize(targetDir)), [LOADER_FILE_NAME]);
});

test("reinstall with identical content is a no-op (no backup)", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  const source = "-- same\n";
  await installAutoexec({ targetDir, confirmed: true, loaderSource: source });
  const again = await installAutoexec({ targetDir, confirmed: true, loaderSource: source });
  assert.equal(again.created, false);
  assert.equal(again.backupCreated, false);
  assert.equal(again.backupPath, undefined);
  assert.equal(again.bytes, Buffer.byteLength(source, "utf8"));
  assert.deepEqual(await readdir(path.normalize(targetDir)), [LOADER_FILE_NAME]);
});

test("differing existing file is backed up to .bak-<ts> and never deleted", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  const oldSource = "-- old loader v1\n";
  const newSource = "-- new loader v2\n";
  await installAutoexec({ targetDir, confirmed: true, loaderSource: oldSource });
  const res = await installAutoexec({
    targetDir,
    confirmed: true,
    loaderSource: newSource,
    now: () => 1700000000123,
  });
  assert.equal(res.created, true);
  assert.equal(res.backupCreated, true);
  assert.equal(res.backupPath, `${path.join(path.normalize(targetDir), LOADER_FILE_NAME)}.bak-1700000000123`);
  assert.equal(await readFile(res.path, "utf8"), newSource);
  assert.equal(await readFile(res.backupPath as string, "utf8"), oldSource);
  const files = (await readdir(path.normalize(targetDir))).sort();
  assert.deepEqual(files, [`${LOADER_FILE_NAME}.bak-1700000000123`, LOADER_FILE_NAME].sort());
});

test("backup name collision gets a -1 suffix; unrelated files are untouched", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  await installAutoexec({ targetDir, confirmed: true, loaderSource: "v1\n", now: () => 1000 });
  // Pre-create the timestamped backup name that the next install will want.
  const file = path.join(path.normalize(targetDir), LOADER_FILE_NAME);
  await writeFile(`${file}.bak-2000`, "earlier backup\n", "utf8");
  await writeFile(path.join(path.normalize(targetDir), "user-script.lua"), "-- mine\n", "utf8");
  const res = await installAutoexec({ targetDir, confirmed: true, loaderSource: "v2\n", now: () => 2000 });
  assert.equal(res.backupPath, `${file}.bak-2000-1`);
  assert.equal(await readFile(res.backupPath as string, "utf8"), "v1\n");
  assert.equal(await readFile(`${file}.bak-2000`, "utf8"), "earlier backup\n");
  assert.equal(await readFile(path.join(path.normalize(targetDir), "user-script.lua"), "utf8"), "-- mine\n");
  assert.equal(await readFile(file, "utf8"), "v2\n");
});

test("backupExisting: false overwrites without a backup", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  await installAutoexec({ targetDir, confirmed: true, loaderSource: "v1\n" });
  const res = await installAutoexec({ targetDir, confirmed: true, loaderSource: "v2\n", backupExisting: false });
  assert.equal(res.created, true);
  assert.equal(res.backupCreated, false);
  assert.equal(res.backupPath, undefined);
  assert.deepEqual(await readdir(path.normalize(targetDir)), [LOADER_FILE_NAME]);
  assert.equal(await readFile(res.path, "utf8"), "v2\n");
});

test("invalid targetDir / loaderSource raise typed errors before touching the disk", async () => {
  const dir = await tmpDir();
  const ok = path.join(dir, "autoexec");
  for (const bad of ["", "  ", "relative\\autoexec", "autoexec", "C:\\bad\0dir"]) {
    await assert.rejects(
      () => installAutoexec({ targetDir: bad, confirmed: true, loaderSource: "-- x\n" }),
      (err: unknown) => {
        assert.ok(err instanceof AutoexecError);
        assert.equal(err.code, "invalid_target_dir");
        return true;
      },
    );
  }
  assert.deepEqual(await readdir(dir), []);
  for (const src of ["", undefined as unknown as string, 5 as unknown as string]) {
    await assert.rejects(
      () => installAutoexec({ targetDir: ok, confirmed: true, loaderSource: src }),
      (err: unknown) => {
        assert.ok(err instanceof AutoexecError);
        assert.equal(err.code, "invalid_loader_source");
        return true;
      },
    );
  }
  assert.deepEqual(await readdir(dir), []);
});

test("bytes counts UTF-8 bytes, not UTF-16 code units", async () => {
  const dir = await tmpDir();
  const targetDir = path.join(dir, "autoexec");
  const source = "-- \u00e9\u00e9\u00e9 \u2603\n";
  const res = await installAutoexec({ targetDir, confirmed: true, loaderSource: source });
  assert.equal(res.bytes, Buffer.byteLength(source, "utf8"));
  assert.notEqual(res.bytes, source.length);
  assert.equal(await readFile(res.path, "utf8"), source);
});
