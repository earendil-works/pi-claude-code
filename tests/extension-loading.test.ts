import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";

// Exercise Pi's module aliases, not Node's direct package resolution.
const { loadExtensions } = await import(
  new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
);

async function isolatedAgentDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-claude-profiles-"));
  const previous = process.env;
  process.env = { ...previous, PI_CODING_AGENT_DIR: dir };
  delete process.env.PI_CLAUDE_CODE_PROFILES;
  t.after(async () => {
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("registers independent named logins without overriding the default", async (t) => {
  const dir = await isolatedAgentDir(t);
  const work = join(dir, "work profile");
  const home = join(homedir(), ".claude-personal");
  const path = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const config = join(dir, "claude-code.json");
  await writeFile(config, "{");
  assert.match((await loadExtensions([path], dir)).errors[0].error, /Invalid JSON.*claude-code.json/);
  await writeFile(config, JSON.stringify({ profiles: { work, home: "relative" } }));
  const invalid = await loadExtensions([path], tmpdir());
  assert.match(invalid.errors[0].error, /absolute/);
  assert.equal(invalid.runtime.pendingNativeProviderRegistrations.length, 0);
  await writeFile(config, JSON.stringify({ profiles: { work, home: "~/.claude-personal" } }));
  const result = await loadExtensions([path], tmpdir());
  assert.deepEqual(result.errors, []);
  const registrations: { provider: Provider }[] = result.runtime.pendingNativeProviderRegistrations;
  const providers = registrations.map(({ provider }) => provider);
  assert.deepEqual(providers.map((p) => p.id), ["claude-code", "claude-code-work", "claude-code-home"]);
  const dirs = await Promise.all(providers.map(async (provider) => {
    assert.ok(provider.getModels().every((model) => model.provider === provider.id));
    const result = await provider.auth.apiKey!.resolve({
      ctx: {
        env: async (name) => name === "PI_CLAUDE_CODE_CONFIG_DIR" ? "default" : undefined,
        fileExists: async () => false,
      },
      signal: new AbortController().signal,
    });
    if (provider.id !== "claude-code") {
      assert.equal(result?.env?.CLAUDE_CODE_OAUTH_TOKEN, "");
      assert.equal(result?.env?.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, "");
    }
    return result?.env?.PI_CLAUDE_CODE_CONFIG_DIR;
  }));
  assert.deepEqual(dirs, ["default", work, home]);

  // A directory not set up on this machine should not launch a CLI probe.
  const status = await providers[1].auth.apiKey!.check!({
    ctx: { env: async () => assert.fail("unexpected probe"), fileExists: async () => false },
    signal: new AbortController().signal,
  });
  assert.equal(status, undefined);

  process.env.PI_CLAUDE_CODE_PROFILES = JSON.stringify({ other: work });
  const override = await loadExtensions([path], dir);
  assert.deepEqual(override.errors, []);
  assert.equal(override.runtime.pendingNativeProviderRegistrations.length, 2);
  assert.equal(override.runtime.pendingNativeProviderRegistrations[1].provider.id, "claude-code-other");
});

test("can omit the default login even with a profile override", async (t) => {
  const dir = await isolatedAgentDir(t);
  const path = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const config = join(dir, "claude-code.json");
  await writeFile(config, JSON.stringify({ includeDefault: "false" }));
  assert.match((await loadExtensions([path], dir)).errors[0].error, /boolean includeDefault/);

  await writeFile(config, JSON.stringify({ includeDefault: false, profiles: { work: dir } }));
  const result = await loadExtensions([path], dir);
  assert.deepEqual(result.errors, []);
  const registrations: { provider: Provider }[] = result.runtime.pendingNativeProviderRegistrations;
  assert.deepEqual(registrations.map(({ provider }) => provider.id), ["claude-code-work"]);
  const status = result.extensions[0].commands.get("claude-code-status");
  let notice = "";
  await status.handler("", { ui: { notify: (message: string) => { notice = message; } } });
  assert.match(notice, /Select a Claude Code profile/);

  process.env.PI_CLAUDE_CODE_PROFILES = "{}";
  const empty = await loadExtensions([path], dir);
  assert.deepEqual(empty.errors, []);
  assert.equal(empty.runtime.pendingNativeProviderRegistrations.length, 0);
});

test("loads an installed extension without local peer dependencies", async (t) => {
  const directory = await isolatedAgentDir(t);
  await cp(new URL("../src/", import.meta.url), join(directory, "src"), { recursive: true });

  const result = await loadExtensions([join(directory, "src/index.ts")], directory);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  assert.equal(result.extensions[0].commands.has("claude-code-status"), true);
  const registrations = result.runtime.pendingNativeProviderRegistrations;
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].provider.id, "claude-code");
  assert.ok(registrations[0].provider.getModels().length > 0);
});
