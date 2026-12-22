import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import claudeCodeExtension from "../src/index.ts";
import { modelFromDiscovery, modelSwitchKey, substitutedModel } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";

const opus = modelFromDiscovery({
  value: "claude-opus-5-6",
  resolvedModel: "claude-opus-5-6",
  displayName: "Opus",
  description: "Opus 5.6",
});

interface ReplyOptions {
  startModel: string;
  deltaUsage?: Record<string, unknown>;
  finalUsage?: Record<string, unknown>;
}

async function reply(t: TestContext, options: ReplyOptions) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-switch-"));
  t.after(async () => {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  });
  const usage = { input_tokens: 3, output_tokens: 1 };
  const deltaUsage = { ...usage, ...(options.deltaUsage ?? {}) };
  const finalUsage = { ...usage, ...(options.finalUsage ?? options.deltaUsage ?? {}) };
  const message = { id: "m", role: "assistant", model: options.startModel, content: [], usage };
  const lines = [
    { type: "stream_event", event: { type: "message_start", message } },
    { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: deltaUsage } },
    { type: "stream_event", event: { type: "message_stop" } },
    { type: "assistant", message: { ...message, usage: finalUsage, stop_reason: "end_turn" } },
    { type: "result", subtype: "success", is_error: false, usage: finalUsage },
  ].map((line) => JSON.stringify(line));
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
for await (const line of readline.createInterface({input: process.stdin})) {
  if (JSON.parse(line).type === "user") for (const out of ${JSON.stringify(lines)}) console.log(out);
}
`,
  );
  // Windows cannot execute a shebang script directly; go through a .cmd shim.
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) {
    await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  }
  await chmod(executable, 0o755);
  return streamClaudeCode(
    opus,
    { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] } as never,
    { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
  ).result();
}

test("records fallback_message usage iterations over message_start", async (t) => {
  const fromDelta = await reply(t, {
    startModel: "claude-opus-5-6",
    deltaUsage: { iterations: [{ type: "fallback_message", model: "claude-opus-5-5" }] },
    finalUsage: {},
  });
  assert.equal(fromDelta.responseModel, "claude-opus-5-5");

  const fromFinal = await reply(t, {
    startModel: "claude-opus-5-6",
    finalUsage: { iterations: [{ type: "fallback_message", model: "claude-opus-5-5" }] },
  });
  assert.equal(fromFinal.responseModel, "claude-opus-5-5");

  const clearedByFallback = await reply(t, {
    startModel: "claude-opus-5-5",
    finalUsage: { iterations: [{ type: "fallback_message", model: "claude-opus-5-6" }] },
  });
  assert.equal(clearedByFallback.responseModel, undefined);
});

test("ignores aliases, snapshot dates, context suffixes, and default on either side", () => {
  assert.equal(substitutedModel("claude-haiku-4-5", "claude-haiku-4-5-20251001"), undefined);
  assert.equal(substitutedModel("claude-opus-5-6[1m]", "claude-opus-5-6"), undefined);
  assert.equal(substitutedModel("opus", "claude-opus-5-5-20260101"), undefined);
  assert.equal(substitutedModel("default", "claude-opus-5-6"), undefined);
  assert.equal(substitutedModel("claude-opus-5-5", "default[1m]"), undefined);
  assert.equal(substitutedModel("claude-opus-5-6", "claude-opus-5"), "claude-opus-5");
  assert.equal(
    modelSwitchKey("claude-opus-5-6", "claude-opus-5-5-20260101"),
    modelSwitchKey("claude-opus-5-6", "claude-opus-5-5"),
  );
});

test("warns once per switch, ignores aborts/pre-response errors, and resets on session or model changes", () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  claudeCodeExtension({
    registerProvider() {},
    registerCommand() {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
  } as never);
  const notices: unknown[][] = [];
  const end = (opts: { responseModel?: string; responseId?: string; model?: string; provider?: string; stopReason?: string } = {}) =>
    handlers.get("message_end")?.(
      {
        message: {
          role: "assistant",
          provider: opts.provider ?? "claude-code",
          model: opts.model ?? "claude-opus-5-6",
          responseModel: opts.responseModel,
          responseId: opts.responseId,
          stopReason: opts.stopReason ?? "stop",
        },
      },
      { ui: { notify: (...args: unknown[]) => notices.push(args) } },
    );

  end();
  end({ model: "default", responseModel: "claude-opus-5-6" });
  end({ responseModel: "other", provider: "openrouter" });
  assert.equal(notices.length, 0);

  end({ responseModel: "claude-opus-5-5-20260101" });
  end({ responseModel: "claude-opus-5-5" });
  assert.deepEqual(notices, [
    ["Claude switched models: claude-opus-5-5-20260101 answered instead of claude-opus-5-6", "warning"],
  ]);

  end({ stopReason: "error" });
  end({ stopReason: "aborted", responseId: "m_aborted" });
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 1);

  end({ stopReason: "error", responseId: "m_refusal" });
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 2);

  for (const event of ["session_start", "session_tree", "model_select"]) {
    handlers.get(event)?.({}, {});
    end({ responseModel: "claude-opus-5-5" });
  }
  assert.equal(notices.length, 5);
});
