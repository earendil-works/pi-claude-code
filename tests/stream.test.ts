import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";

const longName = "mcp__cloudflare_builds__workers_builds_get_build_logs";
for (const [label, declaredName, expectedName, discover] of [
  ["passes unknown tool names through", "mcp__datadog__aggregate_rum_events", "aggregate_rum_events", false],
  ["maps a discovered tool back to its Pi name", longName, longName, true],
] as const) test(label, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
${discover ? `
const { execFileSync } = await import("node:child_process");
const { readFileSync } = await import("node:fs");
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const { pi } = JSON.parse(option("--mcp-config")).mcpServers;
const listing = execFileSync(pi.command, pi.args, {
  input: JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/list"}) + "\\n",
  encoding: "utf8", env: {...process.env, ...pi.env},
});
const wireName = "mcp__pi__" + JSON.parse(listing).result.tools[0].name;
const settings = JSON.parse(readFileSync(option("--settings"), "utf8"));
if (!JSON.parse(settings.env.CLAUDE_CODE_EXTRA_BODY).tools.some(t => t.name === wireName)) {
  throw new Error("Discovered tool is absent from native declarations: " + wireName);
}
` : 'const wireName = "mcp__pi__aggregate_rum_events";'}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "tool_fake", name: wireName, input: {query: "*"}}];
  const events = [
    {type: "message_start", message: {id: "m_fake", model: "claude-opus-5-6", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", id: "tool_fake", name: wireName, input: {}}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: '{"query":"*"}'}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "tool_use"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_fake", role: "assistant", content, stop_reason: "tool_use", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const stream = streamClaudeCode(
      model,
      {
        systemPrompt: "system",
        messages: [
          {
            role: "system",
            content: "system",
            toolsAdded: [{ name: declaredName, description: "Probe", parameters: { type: "object" } }],
            timestamp: 0,
          },
          { role: "user", content: [{ type: "text", text: "Run the probe" }], timestamp: 1 },
        ],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "toolUse", message.errorMessage);
    // Replay tags turns with the model that answered, not the requested alias.
    assert.equal(message.responseModel, "claude-opus-5-6");
    assert.deepEqual(
      message.content.map((block) => (block.type === "toolCall" ? [block.name, block.arguments] : block.type)),
      [[expectedName, { query: "*" }]],
    );
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
});

/** A fake worker whose every turn is a fresh, cache-writing text reply. */
async function traceWorker(reply: string): Promise<{ root: string; executable: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-cache-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 4000};
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.shouldQuery === false) { console.log(JSON.stringify({type: "result", num_turns: 0, ...(frame.uuid ? {uuid: frame.uuid} : {})})); continue; }
  if (frame.type !== "user") continue;
  const events = [
    {type: "message_start", message: {id: "m_cache", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
    {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: "${reply}"}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "end_turn"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_cache", role: "assistant", content: [{type: "text", text: "${reply}"}], stop_reason: "end_turn", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "success", is_error: false, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);
  return { root, executable };
}

for (const [label, injected, expectWarning] of [
  ["warns when each request carries a message that history does not keep", true, true],
  ["does not warn when history simply grows", false, false],
] as const) {
  test(label, async () => {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const { root, executable } = await traceWorker("ok");
    const sessionId = "session-cache-watch";
    const system = { role: "system", content: "system", timestamp: 0 };
    const user = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp });
    const assistant = (text: string, timestamp: number) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp,
    });
    // An extension that adds a message to each request without persisting it:
    // the message shows up in every request and is absent from every history.
    const extra = injected
      ? [{ role: "user", content: [{ type: "text", text: "per-request note" }], timestamp: 900 }]
      : [];
    const histories: unknown[][] = [
      [system, user("a", 1), ...extra],
      [system, user("a", 1), assistant("ok", 2), user("b", 3), ...extra],
      [system, user("a", 1), assistant("ok", 2), user("b", 3), assistant("ok", 4), user("c", 5), ...extra],
    ];

    try {
      const diagnostics: string[][] = [];
      for (const messages of histories) {
        const message = await streamClaudeCode(
          model,
          { messages } as never,
          {
            env: { PI_CLAUDE_CODE_COMMAND: executable },
            timeoutMs: 5_000,
            cacheRetention: "none",
            sessionId,
          } as never,
        ).result();
        assert.equal(message.stopReason, "stop", message.errorMessage);
        diagnostics.push((message.diagnostics ?? []).map((entry) => entry.type));
      }

      const flagged = diagnostics.map((types) => types.includes("claude-code.cache-rewrite"));
      assert.deepEqual(flagged, [false, false, expectWarning]);
    } finally {
      await closeClaudeProcesses();
      await rm(root, { recursive: true, force: true });
    }
  });
}
