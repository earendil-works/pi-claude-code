import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";

// Exercise Pi's module aliases, not Node's direct package resolution.
const { loadExtensions } = await import(
  new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
);

test("registers independent named logins without overriding the default", async (t) => {
  const previous = process.env.PI_CLAUDE_CODE_PROFILES;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CLAUDE_CODE_PROFILES;
    else process.env.PI_CLAUDE_CODE_PROFILES = previous;
  });
  const work = join(tmpdir(), "work profile");
  const home = join(tmpdir(), "personal");
  const path = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  process.env.PI_CLAUDE_CODE_PROFILES = JSON.stringify({ work, home: "relative" });
  const invalid = await loadExtensions([path], tmpdir());
  assert.match(invalid.errors[0].error, /absolute/);
  assert.equal(invalid.runtime.pendingNativeProviderRegistrations.length, 0);
  process.env.PI_CLAUDE_CODE_PROFILES = JSON.stringify({ work, home });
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
});

test("loads an installed extension without local peer dependencies", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-claude-code-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
