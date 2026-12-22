import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import claudeCodeExtension from "../src/index.ts";
import { modelFromDiscovery, modelSwitchKey, substitutedModel } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";
import { TurnRelay } from "../src/turn-relay.ts";

const opus = modelFromDiscovery({
  value: "claude-opus-5-6",
  resolvedModel: "claude-opus-5-6",
  displayName: "Opus",
  description: "Opus 5.6",
});

interface ReplyOptions {
  startModel?: string;
  finalModel?: string;
  delta?: Record<string, unknown>;
  final?: Record<string, unknown>;
  deltaUsage?: Record<string, unknown>;
  finalUsage?: Record<string, unknown>;
}

async function reply(t: TestContext, options: ReplyOptions, model = opus) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-switch-"));
  t.after(async () => {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  });
  const usage = { input_tokens: 3, output_tokens: 1 };
  const deltaUsage = { ...usage, ...(options.deltaUsage ?? {}) };
  const finalUsage = { ...usage, ...(options.finalUsage ?? options.deltaUsage ?? {}) };
  const startMessage = {
    id: "m",
    role: "assistant",
    ...(options.startModel !== undefined ? { model: options.startModel } : {}),
    content: [],
    usage,
  };
  const finalMessage = {
    id: "m",
    role: "assistant",
    ...(options.finalModel !== undefined ? { model: options.finalModel } : {}),
    content: [],
    usage: finalUsage,
    ...(options.final ?? options.delta ?? {}),
  };
  const lines = [
    { type: "stream_event", event: { type: "message_start", message: startMessage } },
    { type: "stream_event", event: { type: "message_delta", delta: options.delta ?? {}, usage: deltaUsage } },
    { type: "stream_event", event: { type: "message_stop" } },
    { type: "assistant", message: finalMessage },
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
    model,
    { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] } as never,
    { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
  ).result();
}

test("records responseModel from message_start, falling back to final message only when omitted", async (t) => {
  const switched = await reply(t, {
    startModel: "claude-opus-5-5",
    finalModel: "claude-opus-5-5",
    delta: { stop_reason: "end_turn" },
  });
  assert.equal(switched.stopReason, "stop", switched.errorMessage);
  assert.equal(switched.model, "claude-opus-5-6");
  assert.equal(switched.responseModel, "claude-opus-5-5");

  const same = await reply(t, {
    startModel: "claude-opus-5-6",
    finalModel: "claude-opus-5-5",
    delta: { stop_reason: "end_turn" },
  });
  assert.equal(same.responseModel, undefined);

  const startWins = await reply(t, {
    startModel: "claude-opus-5-5",
    finalModel: "claude-opus-5",
    delta: { stop_reason: "end_turn" },
  });
  assert.equal(startWins.responseModel, "claude-opus-5-5");

  const finalOnly = await reply(t, {
    finalModel: "claude-opus-5-5",
    delta: { stop_reason: "end_turn" },
  });
  assert.equal(finalOnly.responseModel, "claude-opus-5-5");

  const fallbackIteration = await reply(t, {
    startModel: "claude-opus-5-6",
    finalModel: "claude-opus-5-6",
    delta: { stop_reason: "end_turn" },
    deltaUsage: {
      iterations: [
        { type: "message", model: "claude-opus-5-6" },
        { type: "fallback_message", model: "claude-opus-5-5" },
      ],
    },
    finalUsage: {},
  });
  assert.equal(fallbackIteration.responseModel, "claude-opus-5-5");

  const fallbackDeltaOnly = await reply(t, {
    finalModel: "claude-opus-5",
    delta: { stop_reason: "end_turn" },
    deltaUsage: {
      iterations: [{ type: "fallback_message", model: "claude-opus-5-5" }],
    },
    finalUsage: {},
  });
  assert.equal(fallbackDeltaOnly.responseModel, "claude-opus-5-5");

  const fallbackFinalOnly = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: { stop_reason: "end_turn" },
    finalUsage: { iterations: [{ type: "fallback_message", model: "claude-opus-5-5" }] },
  });
  assert.equal(fallbackFinalOnly.responseModel, "claude-opus-5-5");
});

test("reports refusal details, keeps streamed details on finish, and never triggers retry or overflow", async (t) => {
  const refused = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: {
        type: "refusal",
        category: " cyber ",
        explanation: " Declined. ",
        fallback_credit_token: "secret-token",
      },
    },
    final: {
      stop_reason: "refusal",
      stop_details: { fallback_credit_token: "secret-token" },
    },
  });
  assert.equal(refused.stopReason, "error");
  assert.equal(refused.errorMessage, "The model refused to complete the request [cyber]: Declined.");
  assert.equal(isRetryableAssistantError(refused), false);
  const refusalDiag = refused.diagnostics?.find((d) => d.type === "claude-code.refusal");
  assert.deepEqual(refusalDiag?.details, {
    type: "refusal",
    category: "cyber",
    explanation: "Declined.",
  });
  assert.equal(JSON.stringify(refused.diagnostics).includes("secret-token"), false);

  const categoryOnly = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: { stop_reason: "refusal", stop_details: { category: "bio", explanation: "   " } },
  });
  assert.equal(categoryOnly.errorMessage, "The model refused to complete the request [bio]");

  const explanationOnly = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: { stop_reason: "refusal", stop_details: { category: null, explanation: "Policy limit." } },
  });
  assert.equal(explanationOnly.errorMessage, "The model refused to complete the request: Policy limit.");

  const bare = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: { stop_reason: "refusal", stop_details: { category: "  ", explanation: 42 } },
  });
  assert.equal(bare.errorMessage, "The model refused to complete the request");

  const blankFinal = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: { category: "cyber", explanation: "Declined." },
    },
    final: {
      stop_reason: "refusal",
      stop_details: { category: " ", explanation: 42 },
    },
  });
  assert.equal(blankFinal.errorMessage, "The model refused to complete the request [cyber]: Declined.");
  assert.ok(blankFinal.diagnostics?.some((d) => d.type === "claude-code.refusal"));

  // Explanations whose text matches Pi's retry or overflow classifiers must stay non-retryable and non-overflow.
  const retryLike = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: { category: "cyber", explanation: "This request involves bypassing rate limits." },
    },
  });
  assert.equal(retryLike.stopReason, "error");
  assert.equal(retryLike.errorMessage, "The model refused to complete the request [cyber]");
  assert.equal(isRetryableAssistantError(retryLike), false);
  assert.equal(isContextOverflow(retryLike), false);
  assert.ok(retryLike.diagnostics?.some((d) => d.type === "claude-code.refusal"));

  const overflowLike = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: { category: "policy", explanation: "The prompt is too long for this classifier." },
    },
  });
  assert.equal(overflowLike.errorMessage, "The model refused to complete the request [policy]");
  assert.equal(isRetryableAssistantError(overflowLike), false);
  assert.equal(isContextOverflow(overflowLike), false);
  assert.ok(overflowLike.diagnostics?.some((d) => d.type === "claude-code.refusal"));

  // Refusals bypass normalizeError, so wording matching normalizeError's broader regex stays intact.
  const normalizeLike = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: { category: "cyber", explanation: "It discusses context length attacks." },
    },
  });
  assert.equal(
    normalizeLike.errorMessage,
    "The model refused to complete the request [cyber]: It discusses context length attacks.",
  );
  assert.equal(isContextOverflow(normalizeLike), false);

  const unsafeCategory = await reply(t, {
    startModel: "claude-opus-5-6",
    delta: {
      stop_reason: "refusal",
      stop_details: { category: "timeout", explanation: "Connection timed out." },
    },
  });
  assert.equal(unsafeCategory.errorMessage, "The model refused to complete the request");
  assert.equal(isRetryableAssistantError(unsafeCategory), false);
  assert.equal(isContextOverflow(unsafeCategory), false);
  assert.ok(unsafeCategory.diagnostics?.some((d) => d.type === "claude-code.refusal"));
});

test("relay preserves refusal stop_details and denies native fallback retries", async (t) => {
  const upstream = http.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // drain
    }
    response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_refusal" });
    const usage = { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const events = [
      { type: "message_start", message: { id: "m_ref", model: "claude-opus-5-6", role: "assistant", content: [], usage } },
      {
        type: "message_delta",
        delta: {
          stop_reason: "refusal",
          stop_details: { type: "refusal", category: "cyber", explanation: "Declined." },
        },
        usage,
      },
      { type: "message_stop" },
    ];
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const port = await new Promise<number>((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      resolve(address.port);
    });
  });
  const relay = new TurnRelay(`http://127.0.0.1:${port}`, 5_000, () => {});
  t.after(async () => {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const baseUrl = await relay.start();
  const first = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(first.status, 200);
  await first.text();
  const retry = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
  assert.equal(retry.status, 400);
  await relay.settled();
  assert.equal(relay.denied, 1);
  assert.equal(relay.capture.complete, true);
  assert.deepEqual(relay.capture.message?.stop_details, {
    type: "refusal",
    category: "cyber",
    explanation: "Declined.",
  });
});

test("ignores aliases, snapshot dates, context suffixes, and default", () => {
  assert.equal(substitutedModel("claude-haiku-4-5", "claude-haiku-4-5-20251001"), undefined);
  assert.equal(substitutedModel("claude-opus-5-6[1m]", "claude-opus-5-6"), undefined);
  assert.equal(substitutedModel("opus", "claude-opus-5-5-20260101"), undefined);
  assert.equal(substitutedModel("claude-opus-5-6", undefined), undefined);
  assert.equal(substitutedModel("claude-opus-5-6", "   "), undefined);
  assert.equal(substitutedModel("default", "claude-opus-5-6"), undefined);
  assert.equal(substitutedModel("default[1m]", "claude-opus-5-5"), undefined);
  assert.equal(substitutedModel("claude-opus-5-6", "claude-opus-5"), "claude-opus-5");
  assert.equal(
    modelSwitchKey("claude-opus-5-6", "claude-opus-5-5-20260101"),
    modelSwitchKey("claude-opus-5-6", "claude-opus-5-5"),
  );
});

test("warns once per switch, preserves state across failed turns, and resets on session changes", () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  claudeCodeExtension({
    registerProvider() {},
    registerCommand() {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
  } as never);
  const notices: unknown[][] = [];
  const end = (
    opts: { responseModel?: string; responseId?: string; model?: string; provider?: string; stopReason?: string } = {},
  ) =>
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

  // Snapshot-dated and unversioned served IDs for the same model only warn once.
  end({ responseModel: "claude-opus-5-5-20260101" });
  end({ responseModel: "claude-opus-5-5" });
  assert.deepEqual(notices, [
    ["Claude switched models: claude-opus-5-5-20260101 answered instead of claude-opus-5-6", "warning"],
  ]);

  // Failed/aborted turns before message_start must not reset the announced switch.
  end({ stopReason: "error" });
  end({ stopReason: "aborted" });
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 1);

  // Completed refusals from the selected model (with or without a snapshot-dated responseModel) clear state consistently.
  end({ stopReason: "error", responseId: "m_refusal_exact" });
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 2);

  end({ stopReason: "error", responseId: "m_refusal_dated", responseModel: "claude-opus-5-6-20260101" });
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 3);

  // Returning to the selected model clears the state so a later switch warns again.
  end();
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 4);

  // Session start / tree navigation resets state so a fresh session warns again.
  handlers.get("session_start")?.({}, {});
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 5);

  handlers.get("session_tree")?.({}, {});
  end({ responseModel: "claude-opus-5-5" });
  assert.equal(notices.length, 6);
});
