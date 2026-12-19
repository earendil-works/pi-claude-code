import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { commandCandidates, resolveClaudeExecutable } from "../src/claude-cli.ts";

const win32 = process.platform === "win32";

test("lists each Windows candidate once, in PATH then PATHEXT order", { skip: !win32 }, () => {
  const env = { PATH: ["C:\\a", "C:\\B", "c:\\A", "C:\\b"].join(delimiter), PATHEXT: ".EXE;.CMD;.exe;;.CMD" };
  assert.deepEqual(commandCandidates("claude", env), [
    "C:\\a\\claude.EXE",
    "C:\\a\\claude.CMD",
    "C:\\B\\claude.EXE",
    "C:\\B\\claude.CMD",
  ]);
  // A command that already has an extension is tried as-is in each directory.
  assert.deepEqual(commandCandidates("claude.ps1", env), ["C:\\a\\claude.ps1", "C:\\B\\claude.ps1"]);
});

test("resolves a command with a path separator without searching PATH", () => {
  const env = { PATH: "unused", PATHEXT: ".EXE" };
  assert.deepEqual(commandCandidates(join("bin", "claude"), env), [resolve("bin", "claude")]);
});

test("resolves Claude Code on a long PATH in well under a second", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-resolve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // 120 missing directories, each listed twice in different case, ahead of
  // the real one, with a PATHEXT that repeats its suffixes: the shape of a
  // developer machine whose lookup used to take seconds.
  const dirs = Array.from({ length: 120 }, (_, i) => join(root, `missing-${i}`));
  const target = join(root, "bin");
  await mkdir(target);
  const name = win32 ? "claude.CMD" : "claude";
  await writeFile(join(target, name), win32 ? "@ECHO off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
  const env = {
    PATH: [...dirs, ...dirs.map((d) => d.toUpperCase()), target].join(delimiter),
    PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PY;.RB;.RB;.RBW;.RBW",
  };

  const started = performance.now();
  const resolved = await resolveClaudeExecutable(env);
  const elapsed = performance.now() - started;

  assert.equal(resolved?.toLowerCase(), join(target, name).toLowerCase());
  assert.ok(elapsed < 750, `lookup took ${elapsed.toFixed(0)} ms`);
});

test("follows PATH order as executables come and go", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-resolve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, "a");
  const second = join(root, "b");
  await mkdir(first);
  await mkdir(second);
  const name = win32 ? "claude.EXE" : "claude";
  await writeFile(join(first, name), "", { mode: 0o755 });
  await writeFile(join(second, name), "", { mode: 0o755 });
  const env = { PATH: [first, second].join(delimiter), PATHEXT: ".EXE" };

  assert.equal(await resolveClaudeExecutable(env), join(first, name));
  await rm(join(first, name));
  assert.equal(await resolveClaudeExecutable(env), join(second, name));
  // An install into an earlier PATH directory wins on the next lookup.
  await writeFile(join(first, name), "", { mode: 0o755 });
  assert.equal(await resolveClaudeExecutable(env), join(first, name));
});

test("returns undefined when no candidate exists", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-resolve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await resolveClaudeExecutable({ PATH: root, PATHEXT: ".EXE" }), undefined);
});
