import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeRequest,
  digest,
  flushTraces,
  RequestTrace,
  TRACE_DIR_ENV,
  registeredTraceCount,
  requestTrace,
  usageSummary,
  type TurnTrace,
} from "../src/trace.ts";

function body(messages: unknown[], extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 8192,
      system: [{ type: "text", text: "secret system prompt", cache_control: { type: "ephemeral" } }],
      tools: [
        { name: "bash", description: "run", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
        { name: "read", description: "read", input_schema: { type: "object" } },
      ],
      messages,
      ...extra,
    }),
  );
}

const USER_ONE = { role: "user", content: [{ type: "text", text: "first question" }] };
const ASSISTANT_ONE = { role: "assistant", content: [{ type: "text", text: "first answer" }] };

async function traceDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-claude-code-trace-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "trace");
}

test("describes a request by shape without its content", () => {
  const shape = describeRequest(body([USER_ONE]));
  assert.ok(shape);
  assert.equal(shape.model, "claude-sonnet-4-5-20250929");
  assert.deepEqual(shape.keys, ["max_tokens", "messages", "model", "system", "tools"]);
  assert.equal(shape.system.blocks, 1);
  assert.ok(shape.system.length > 0);
  assert.equal(shape.tools.count, 2);
  assert.deepEqual(shape.messages, [{ role: "user", digest: digest(USER_ONE) }]);
  assert.equal(shape.prefixes.length, 1);
  assert.ok(!JSON.stringify(shape).includes("secret system prompt"));
  assert.ok(!JSON.stringify(shape).includes("first question"));
});

test("ignores missing, malformed and non-object bodies", () => {
  assert.equal(describeRequest(undefined), undefined);
  assert.equal(describeRequest(null), undefined);
  assert.equal(describeRequest(Buffer.alloc(0)), undefined);
  assert.equal(describeRequest("{not json"), undefined);
  assert.equal(describeRequest("[]"), undefined);
  assert.equal(describeRequest("null"), undefined);
  assert.equal(describeRequest(Buffer.from('{"model":"m"}'))?.messages.length, 0);
});

test("labels cache breakpoints where cache_control sits", () => {
  const shape = describeRequest(
    body([
      { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ]),
  );
  assert.deepEqual(shape?.cacheBreakpoints, [
    "system[0]:ephemeral",
    "tools[0]:bash:ephemeral",
    "messages[0].0:text:1h",
  ]);
});

test("prefix digests locate the first message that changed", () => {
  const before = describeRequest(body([USER_ONE, ASSISTANT_ONE, { role: "user", content: "third" }]));
  const after = describeRequest(body([USER_ONE, ASSISTANT_ONE, { role: "user", content: "third, edited" }]));
  assert.ok(before && after);
  assert.notEqual(before.digest, after.digest);
  assert.equal(before.prefixes[0], after.prefixes[0]);
  assert.equal(before.prefixes[1], after.prefixes[1]);
  assert.notEqual(before.prefixes[2], after.prefixes[2]);
  // Two separately built identical requests must produce identical prefixes,
  // otherwise every turn would look rewritten. Different content must not.
  assert.deepEqual(describeRequest(body([USER_ONE]))?.prefixes, describeRequest(body([USER_ONE]))?.prefixes);
  assert.notDeepEqual(describeRequest(body([USER_ONE]))?.prefixes, describeRequest(body([ASSISTANT_ONE]))?.prefixes);
});

test("summarizes only the usage numbers", () => {
  assert.equal(usageSummary(undefined), undefined);
  assert.deepEqual(
    usageSummary({
      input_tokens: 12,
      output_tokens: 34,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 700,
      output_tokens_details: { thinking_tokens: 9 },
    }),
    { input: 12, output: 34, cacheRead: 5000, cacheWrite: 700, reasoning: 9 },
  );
});

test("stays off until a trace directory is configured", async () => {
  assert.equal(await requestTrace({}), undefined);
  assert.equal(await requestTrace({ [TRACE_DIR_ENV]: "   " }), undefined);
});

test("appends one owner-only line per turn and keeps content out of it", async (t) => {
  const directory = await traceDirectory(t);
  const trace = await requestTrace({ [TRACE_DIR_ENV]: directory });
  assert.ok(trace);

  const entry: TurnTrace = {
    at: "2026-12-18T12:00:00.000Z",
    sessionId: "session-1",
    continuation: false,
    durationMs: 42,
    outcome: "ok",
    request: describeRequest(body([USER_ONE])),
    forwarded: describeRequest(body([USER_ONE])),
    response: { status: 200, requestId: "req_1", complete: true, usage: { input: 1, output: 2, cacheRead: 3 } },
    relay: { denials: 0, upstreamFailed: false },
  };
  // An upstream error message quotes the response body, which must not reach the trace.
  const failure = trace.describeError('Claude Code request failed: upstream said: {"error":{"message":"secret body"}}');
  trace.record(entry);
  trace.record({ ...entry, continuation: true, outcome: "error", error: failure });
  await trace.flush();

  // A second request reuses the same process-wide trace instead of a new file.
  assert.equal(await requestTrace({ [TRACE_DIR_ENV]: directory }), trace);

  const files = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  assert.deepEqual(await readdir(directory).then((names) => names.sort()), [files[0]!, "trace.key"]);
  const file = join(directory, files[0]!);
  const text = await readFile(file, "utf8");
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]!).sessionId, "session-1");
  assert.equal(JSON.parse(lines[0]!).response.usage.cacheRead, 3);
  assert.equal(JSON.parse(lines[1]!).continuation, true);
  // The failure keeps its kind and a digest, never its text.
  assert.equal(JSON.parse(lines[1]!).error.kind, "upstream");
  assert.equal(JSON.parse(lines[1]!).error.length, failure.length);
  assert.ok(!text.includes("secret system prompt") && !text.includes("first question"));
  assert.ok(!text.includes("secret body"), "an upstream error body must not reach the trace");

  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, "trace.key"))).mode & 0o777, 0o600);
});

test("digests are keyed per directory so guessed content cannot be confirmed", async (t) => {
  const directory = await traceDirectory(t);
  const trace = await requestTrace({ [TRACE_DIR_ENV]: directory });
  assert.ok(trace);

  const keyed = trace.describe(body([USER_ONE]));
  const unkeyed = describeRequest(body([USER_ONE]));
  assert.ok(keyed && unkeyed);
  assert.notEqual(keyed.messages[0]!.digest, unkeyed.messages[0]!.digest);
  assert.notEqual(keyed.messages[0]!.digest, digest(USER_ONE), "a guess must not match the stored digest");
  assert.notEqual(keyed.system.digest, unkeyed.system.digest);

  // Turns are still comparable within one directory, which the diagnosis needs.
  const other = await RequestTrace.open(directory, new Date("2026-12-18T12:00:01.000Z"), 4242);
  assert.equal(other.describe(body([USER_ONE]))?.messages[0]!.digest, keyed.messages[0]!.digest);
  assert.deepEqual(other.describe(body([USER_ONE]))?.prefixes, keyed.prefixes);
});

test("queued lines are flushed on shutdown, not lost with the process", async (t) => {
  const directory = await traceDirectory(t);
  const trace = await requestTrace({ [TRACE_DIR_ENV]: directory });
  assert.ok(trace);
  trace.record({
    at: "2026-12-18T12:00:00.000Z",
    continuation: false,
    durationMs: 1,
    outcome: "ok",
    response: { complete: true },
    relay: { denials: 0, upstreamFailed: false },
  });
  // No per-trace flush: the shutdown path is what must not drop the last turn.
  await flushTraces();
  const files = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
  assert.equal((await readFile(join(directory, files[0]!), "utf8")).trimEnd().split("\n").length, 1);
});

test("a trace write failure never surfaces", async (t) => {
  const directory = await traceDirectory(t);
  const trace = await requestTrace({ [TRACE_DIR_ENV]: directory });
  assert.ok(trace);
  await rm(directory, { recursive: true, force: true });
  trace.record({
    at: "2026-12-18T12:00:00.000Z",
    continuation: false,
    durationMs: 1,
    outcome: "ok",
    response: { complete: false },
    relay: { denials: 0, upstreamFailed: false },
  });
  await trace.flush();
});

test("registers one shutdown flush per trace, not one per turn", async (t) => {
  const directory = await traceDirectory(t);
  const trace = await requestTrace({ [TRACE_DIR_ENV]: directory });
  assert.ok(trace);
  const before = registeredTraceCount();
  for (let turn = 0; turn < 50; turn += 1) {
    trace.record({
      at: "2026-12-18T12:00:00.000Z",
      continuation: turn > 0,
      durationMs: 1,
      outcome: "ok",
      response: { complete: true },
      relay: { denials: 0, upstreamFailed: false },
    });
  }
  // A registry that grew per turn would flush the same trace fifty times at
  // exit in a long-lived process.
  assert.equal(registeredTraceCount(), before + 1);
  await trace.flush();
});
