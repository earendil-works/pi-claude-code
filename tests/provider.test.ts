import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkedStatus } from "../src/provider.ts";

test("one status check answers a starting Pi, and a logout is checked anew each time", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-status-"));
  const claude = async (name: string, loggedIn: boolean) => {
    const path = join(root, name);
    await writeFile(path, `#!/bin/sh\necho run >> ${path}.runs\necho '{"loggedIn":${loggedIn},"subscriptionType":"max"}'\n`);
    await chmod(path, 0o755);
    return { env: { ...process.env, PI_CLAUDE_CODE_COMMAND: path }, runs: async () => (await readFile(`${path}.runs`, "utf8")).trim().split("\n").length };
  };
  try {
    const signedIn = await claude("in", true);
    await Promise.all(Array.from({ length: 12 }, () => checkedStatus(signedIn.env)));
    assert.equal((await checkedStatus(signedIn.env)).loggedIn, true);
    assert.equal(await signedIn.runs(), 1);

    const signedOut = await claude("out", false);
    await checkedStatus(signedOut.env);
    await checkedStatus(signedOut.env);
    assert.equal(await signedOut.runs(), 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
