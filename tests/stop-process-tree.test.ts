import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { stopProcessTree } from "../src/claude-cli.ts";

const posix = process.platform !== "win32";

function exited(child: ReturnType<typeof spawn>): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

function standIn(script: string): ReturnType<typeof spawn> {
  return spawn(process.execPath, ["-e", `${script};console.log("ready");setInterval(()=>{},1000)`], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

test("stops a worker with SIGTERM so it can flush before exiting", { skip: !posix }, async () => {
  // Stands in for Claude Code: flushes telemetry on SIGTERM, then exits.
  const child = standIn(`process.on("SIGTERM",()=>{console.log("flushed");process.exit(143)})`);
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  const done = exited(child);
  stopProcessTree(child);
  assert.deepEqual(await done, { code: 143, signal: null });
  assert.match(output, /flushed/);
});

test("kills a worker that ignores SIGTERM after the grace period", { skip: !posix }, async () => {
  const child = standIn(`process.on("SIGTERM",()=>{})`);
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  const started = Date.now();
  const done = exited(child);
  stopProcessTree(child, 200);
  assert.equal((await done).signal, "SIGKILL");
  assert.ok(Date.now() - started >= 150);
});
