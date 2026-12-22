import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";

const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;

async function refusedReply(t: TestContext, delta: Record<string, unknown>, final?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-refusal-"));
  t.after(async () => {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  });
  const usage = { input_tokens: 3, output_tokens: 1 };
  const base = { id: "m", role: "assistant", model: model.id, content: [], usage };
  const lines = [
    { type: "stream_event", event: { type: "message_start", message: base } },
    { type: "stream_event", event: { type: "message_delta", delta, usage } },
    { type: "stream_event", event: { type: "message_stop" } },
    { type: "assistant", message: { ...base, ...(final ?? delta) } },
    { type: "result", subtype: "success", is_error: false, usage },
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
    model,
    { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] } as never,
    { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
  ).result();
}

test("includes refusal category and explanation, keeping streamed details on finish", async (t) => {
  const full = await refusedReply(
    t,
    { stop_reason: "refusal", stop_details: { category: " cyber ", explanation: " Declined. " } },
    { stop_reason: "refusal" },
  );
  assert.equal(full.stopReason, "error");
  assert.equal(full.errorMessage, "The model refused to complete the request [cyber]: Declined.");

  const categoryOnly = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: "bio", explanation: "   " },
  });
  assert.equal(categoryOnly.errorMessage, "The model refused to complete the request [bio]");

  const bare = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: " ", explanation: null },
  });
  assert.equal(bare.errorMessage, "The model refused to complete the request");
});

test("keeps refusal errors out of Pi retry, overflow, and normalizeError classifiers", async (t) => {
  const retryLike = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: "cyber", explanation: "This request involves bypassing rate limits." },
  });
  assert.equal(retryLike.errorMessage, "The model refused to complete the request [cyber]");
  assert.equal(isRetryableAssistantError(retryLike), false);
  assert.equal(isContextOverflow(retryLike), false);

  const overflowLike = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: "policy", explanation: "The prompt is too long for this classifier." },
  });
  assert.equal(overflowLike.errorMessage, "The model refused to complete the request [policy]");
  assert.equal(isContextOverflow(overflowLike), false);

  const normalizeLike = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: "cyber", explanation: "It discusses context length attacks." },
  });
  assert.equal(
    normalizeLike.errorMessage,
    "The model refused to complete the request [cyber]: It discusses context length attacks.",
  );
  assert.equal(isContextOverflow(normalizeLike), false);

  const unsafeCategory = await refusedReply(t, {
    stop_reason: "refusal",
    stop_details: { category: "rate_limit", explanation: "Declined." },
  });
  assert.equal(unsafeCategory.errorMessage, "The model refused to complete the request: Declined.");
  assert.equal(isRetryableAssistantError(unsafeCategory), false);
});
