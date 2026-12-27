import assert from "node:assert/strict";
import http from "node:http";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  attachClaudeMemBridge,
  buildClaudeMemMcpConfig,
  CLAUDE_MEM_HOSTED_MCP_URL,
  CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL,
  CLAUDE_MEM_MCP_COMMAND,
  CLAUDE_MEM_USER_AGENT,
  claudeMemConfigFromEnv,
  createClaudeMemClient,
  extractTimelineObservationIds,
  formatClaudeMemContextBlock,
  isLoopbackHostname,
  redactString,
  scrubPrivateTags,
  tryRedactSecrets,
  validateProject,
  validateWorkerUrl,
} from "../src/claude-mem.ts";
import { runClaudeRequest } from "../src/claude-cli.ts";
import claudeCodeExtension from "../src/index.ts";

function makeFakeExtensionApi() {
  const providers: unknown[] = [];
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>();
  const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown> | unknown>>();

  const api = {
    registerProvider(p: unknown) {
      providers.push(p);
    },
    registerCommand(name: string, opts: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }) {
      commands.set(name, opts);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (...args: unknown[]) => Promise<unknown> | unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  } as unknown as ExtensionAPI;

  return { api, providers, commands, tools, handlers };
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startLoopbackServer(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rec: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("disabled by default: zero startup work, zero HTTP calls, and default Pi extension unchanged", async () => {
  const cfg = claudeMemConfigFromEnv({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.allowSave, false);
  assert.equal(cfg.allowRemote, false);

  const server = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  });
  try {
    const client = createClaudeMemClient({ workerUrl: server.url, project: "pi-test" });
    const h = await client.health();
    const s = await client.search({ query: "anything" });
    const r = await client.recall({ query: "anything longer than twenty chars" });
    const m = await client.saveMemory({ text: "hello" });

    assert.equal(h.disabled, true);
    assert.equal(s.disabled, true);
    assert.equal(r.disabled, true);
    assert.equal(m.disabled, true);
    assert.equal(server.requests.length, 0);

    const fake = makeFakeExtensionApi();
    const origEnabled = process.env.CLAUDE_MEM_ENABLED;
    delete process.env.CLAUDE_MEM_ENABLED;
    try {
      claudeCodeExtension(fake.api);
    } finally {
      if (origEnabled !== undefined) process.env.CLAUDE_MEM_ENABLED = origEnabled;
    }
    assert.equal(fake.providers.length, 1);
    assert.deepEqual([...fake.commands.keys()], ["claude-code-status"]);
    assert.equal(fake.tools.size, 0);
    assert.equal(fake.handlers.size, 0);
  } finally {
    await server.close();
  }
});

test("loopback URL, token, proxy bypass, redirect refusal, and project isolation validation", async () => {
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.42"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackHostname("example.com"), false);

  assert.throws(() => validateWorkerUrl("http://example.com:37777"), /allowRemote=true/);
  assert.throws(() => validateWorkerUrl("http://example.com:37777", true, false), /https:\/\//);
  assert.throws(() => validateWorkerUrl("http://example.com:37777", true, true), /https:\/\//);
  assert.equal(validateWorkerUrl("https://cmem.example.com/api/", true, true), "https://cmem.example.com/api");
  assert.throws(() => validateWorkerUrl("http://user:pass@127.0.0.1:37777"), /userinfo/);
  assert.throws(() => validateWorkerUrl("http://127.0.0.1:37777/?a=1"), /query or fragment/);
  assert.throws(() => validateWorkerUrl("http://127.0.0.1:37777/#frag"), /query or fragment/);
  assert.throws(() => validateWorkerUrl("http://127.0.0.1:37777\r\n"), /control/);

  assert.throws(() => validateProject(""), /empty/);
  assert.throws(() => validateProject("   "), /empty/);
  assert.throws(() => validateProject("proj\nbad"), /control/);

  // Fail-closed project isolation on read & lock against overrides
  const client = createClaudeMemClient({
    enabled: true,
    project: "proj-a",
    env: { CLAUDE_MEM_PROJECT: "proj-a" },
  });
  const mismatch = await client.search({ query: "test", project: "proj-b" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.refused, true);

  // Per-request revalidation & 3xx redirect refusal even with HTTP_PROXY set
  const server = await startLoopbackServer((_req, res) => {
    res.writeHead(302, { Location: "http://127.0.0.1:1/evil" });
    res.end();
  });
  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  try {
    const liveCfg = { enabled: true, workerUrl: server.url, project: "proj-a", token: "tok-1" };
    const revalClient = createClaudeMemClient(liveCfg);
    const redirected = await revalClient.health();
    assert.equal(redirected.ok, false);
    assert.equal(redirected.refused, true);
    assert.match(redirected.error ?? "", /redirect/i);

    // Mutate config post-init to invalid URL -> per-request revalidation catches it
    liveCfg.workerUrl = "http://remote.invalid:37777";
    const blocked = await revalClient.health();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.refused, true);
    assert.equal(server.requests.length, 1);
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    await server.close();
  }
});

test("verified :37777 routes, headers, >=20-char semantic routing, timeline parsing, and batch countAccess=false", async () => {
  const server = await startLoopbackServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (u.pathname === "/api/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === "/api/context/semantic") {
      res.end(
        JSON.stringify({
          context: "Semantic context summary",
          count: 1,
          observations: [
            { id: 101, project: "pi-proj", obs_type: "decision", type: "observation", title: "Decision A" },
            { id: 999, project: "other-proj", obs_type: "bug", title: "Cross-project leak" },
          ],
        }),
      );
      return;
    }
    if (u.pathname === "/api/search") {
      res.end(
        JSON.stringify({
          observations: [
            { id: 102, project: "pi-proj", obs_type: "feature", type: "observation", title: "Short match" },
            { id: 103, project: null, obs_type: "note", title: "Null project" },
          ],
        }),
      );
      return;
    }
    if (u.pathname === "/api/timeline") {
      res.end(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: [
                "## User Prompt #888",
                "- #777 inside user prompt block should be ignored",
                "### Timeline",
                "| #101 | Decision A |",
                "- #104: Follow-up observation",
                "See PR #555 and issue #666 in prose.",
                "Observation #105: explicit observation",
              ].join("\n"),
            },
          ],
          observations: [
            { id: 106, project: "pi-proj", title: "Same project row" },
            { id: 777, project: "other-proj", title: "Other project row" },
          ],
        }),
      );
      return;
    }
    if (u.pathname === "/api/observations/batch") {
      res.end(
        JSON.stringify({
          observations: [
            { id: 101, project: "pi-proj", obs_type: "decision", title: "Decision A", text: "Keep native auto-memory off" },
            { id: 999, project: "other-proj", title: "Leaked" },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({}));
  });

  try {
    const client = createClaudeMemClient({
      enabled: true,
      workerUrl: server.url,
      project: "pi-proj",
      token: "secret-tok",
    });

    // 1. Health omits auth headers and browser headers
    const health = await client.health();
    assert.equal(health.ok, true);
    const hReq = server.requests[0]!;
    assert.equal(hReq.headers["user-agent"], CLAUDE_MEM_USER_AGENT);
    assert.equal(hReq.headers["x-claude-mem-token"], undefined);
    assert.equal(hReq.headers.authorization, undefined);
    assert.equal(hReq.headers.origin, undefined);
    assert.equal(hReq.headers.referer, undefined);
    assert.equal(hReq.headers["sec-fetch-mode"], undefined);

    // 2. Blank query short-circuits with 0 HTTP calls
    const blank = await client.semanticContext({ query: "   " });
    assert.equal(blank.ok, true);
    assert.equal(blank.skipped, true);
    assert.equal(server.requests.length, 1);

    // 3. 1-19 char query falls back to /api/search?format=json
    const shortRes = await client.semanticContext({ query: "short query" });
    assert.equal(shortRes.ok, true);
    assert.equal(shortRes.data?.usedSemantic, false);
    assert.equal(shortRes.data?.observations.length, 1);
    assert.equal(shortRes.data?.observations[0]?.id, 102);
    assert.equal(server.requests[1]!.url.startsWith("/api/search?format=json"), true);
    assert.equal(server.requests[1]!.headers["x-claude-mem-token"], "secret-tok");
    assert.equal(server.requests[1]!.headers.authorization, "Bearer secret-tok");

    // 4. >=20 char query hits POST /api/context/semantic with {"q": ...} and preserves {context, count}
    const longRes = await client.recall({ query: "how did pi-claude-code configure replay?" });
    assert.equal(longRes.ok, true);
    assert.equal(longRes.usedSemantic, true);
    assert.equal(longRes.context, "Semantic context summary");
    assert.equal(longRes.count, 1);
    assert.deepEqual(longRes.observationIds, [106, 101, 104, 105]);
    assert.equal(longRes.observations.length, 1);
    assert.equal(longRes.observations[0]?.obs_type, "decision");

    const semReq = server.requests[2]!;
    assert.equal(semReq.method, "POST");
    assert.equal(semReq.url, "/api/context/semantic");
    assert.equal(JSON.parse(semReq.body).q, "how did pi-claude-code configure replay?");

    const tlReq = server.requests[3]!;
    assert.equal(tlReq.url.includes("anchor=101"), true);
    assert.equal(tlReq.url.includes("query="), false);

    const batchReq = server.requests[4]!;
    assert.equal(batchReq.url, "/api/observations/batch");
    assert.equal(JSON.parse(batchReq.body).countAccess, false);
  } finally {
    await server.close();
  }
});

test("timeline rejects anchor+query, rejects neither, and checks isError=true before parsing IDs", async () => {
  const server = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        isError: true,
        observations: [{ id: 123, project: "pi-proj", title: "Should not parse" }],
      }),
    );
  });
  try {
    const client = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: "pi-proj" });
    const both = await client.timeline({ anchor: 1, query: "q" });
    const neither = await client.timeline({});
    assert.equal(both.refused, true);
    assert.equal(neither.refused, true);
    assert.equal(server.requests.length, 0);

    const errored = await client.timeline({ anchor: 1 });
    assert.equal(errored.ok, false);
    assert.match(errored.error ?? "", /isError/);

    const extracted = extractTimelineObservationIds(
      {
        text: "## User Prompt #11\n- #22 inside prompt\n---\n- #33 real item\nInline #44 ignored\nobs_id: 55",
      },
      "pi-proj",
    );
    assert.deepEqual(extracted.observationIds, [33, 55]);
  } finally {
    await server.close();
  }
});

test("linear-time <private> scrubber, reconstructed closer guard, un-monkeypatched oversized refusal, and secret redaction", async () => {
  // Reconstructed </private> closer MUST NOT pop original outer <private> scope
  const reconstructed = scrubPrivateTags(
    '<private>outer secret </priv<private></private>ate> still secret</private> visible',
  );
  assert.equal(reconstructed.failed, false);
  assert.equal(reconstructed.text, " visible");

  // Quoted attributes, nested tags, stray closer, unclosed to EOF
  assert.equal(scrubPrivateTags('<private note="</private>">hidden</private>ok').text, "ok");
  assert.equal(scrubPrivateTags("a<private>b<private>c</private>d</private>e").text, "ae");
  assert.equal(scrubPrivateTags("keep</private>tail").text, "keeptail");
  assert.equal(scrubPrivateTags("pub<private>unclosed").text, "pub");

  // Secret redaction across text/title/metadata keys & values
  const red = redactString(
    "bearer AbCdEf.123 sk-proj-secret123456 ghp_abcdef123456 xoxb-1234567890 AIzaSyA1234567890 AKIA1234567890ABCDEF " +
      "-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----",
  );
  assert.equal(red.includes("AbCdEf"), false);
  assert.equal(red.includes("sk-proj-secret"), false);
  assert.equal(red.includes("ghp_abcdef"), false);
  assert.equal(red.includes("xoxb-1234567890"), false);
  assert.equal(red.includes("AIzaSyA"), false);
  assert.equal(red.includes("AKIA1234567890ABCDEF"), false);
  assert.equal(red.includes("BEGIN RSA PRIVATE KEY"), false);

  const meta = tryRedactSecrets({ "sk-ant-secret123456": "Bearer topsecret999" });
  assert.equal(meta.failed, false);
  assert.equal(JSON.stringify(meta.value).includes("sk-ant-"), false);
  assert.equal(JSON.stringify(meta.value).includes("topsecret999"), false);

  const server = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false }));
  });
  try {
    // allowSave=false default refuses with 0 HTTP calls
    const readOnly = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: "pi-proj" });
    const denied = await readOnly.saveMemory({ text: "hello" });
    assert.equal(denied.refused, true);
    assert.equal(server.requests.length, 0);

    // Un-monkeypatched oversized inputs (>200k default scan cap) refuse with 0 HTTP calls
    const writable = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: "pi-proj", allowSave: true });
    const bigText = await writable.saveMemory({ text: "x".repeat(600_000) });
    const bigTitle = await writable.saveMemory({ text: "ok", title: "t".repeat(250_000) });
    const bigMeta = await writable.saveMemory({ text: "ok", metadata: { blob: "m".repeat(250_000) } });
    const emptyAfter = await writable.saveMemory({ text: "<private>only secret</private>" });

    assert.equal(bigText.refused, true);
    assert.equal(bigText.truncated, true);
    assert.equal(bigTitle.refused, true);
    assert.equal(bigTitle.truncated, true);
    assert.equal(bigMeta.refused, true);
    assert.equal(bigMeta.truncated, true);
    assert.equal(emptyAfter.refused, true);
    assert.equal(server.requests.length, 0);

    // 2xx refusal check (success: false)
    const workerRefused = await writable.saveMemory({ text: "valid observation" });
    assert.equal(workerRefused.ok, false);
    assert.equal(workerRefused.saved, false);
    assert.equal(workerRefused.refused, true);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("response 1 MiB cap, Content-Length integrity, truncated stream, JSON depth guard, and offline degradation", async () => {
  let mode: "oversize-cl" | "truncated" | "deep-json" = "oversize-cl";
  const server = await startLoopbackServer((_req, res) => {
    if (mode === "oversize-cl") {
      res.writeHead(200, { "Content-Length": String(2 * 1024 * 1024), "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (mode === "truncated") {
      res.writeHead(200, { "Content-Length": "100", "Content-Type": "application/json" });
      res.write('{"ok":true');
      res.socket?.destroy();
      return;
    }
    let payload = '{"a":1}';
    for (let i = 0; i < 80; i++) payload = `{"n":${payload}}`;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(payload);
  });

  try {
    const client = createClaudeMemClient({ enabled: true, workerUrl: server.url, project: "pi-proj" });
    const r1 = await client.health();
    assert.equal(r1.ok, false);
    assert.equal(r1.refused, true);

    mode = "truncated";
    const r2 = await client.health();
    assert.equal(r2.ok, false);

    mode = "deep-json";
    const r3 = await client.health();
    assert.equal(r3.ok, false);
    assert.match(r3.error ?? "", /max depth/i);
  } finally {
    await server.close();
  }

  // Offline worker degrades gracefully
  const offlineClient = createClaudeMemClient({
    enabled: true,
    workerUrl: "http://127.0.0.1:1",
    project: "pi-proj",
    timeoutMs: 300,
  });
  const off = await offlineClient.recall({ query: "offline query check for graceful fallback" });
  assert.equal(off.ok, false);
  assert.equal(off.offline, true);
});

test("Pi bridge opt-in tools, command, before_agent_start hook, pinned MCP presets, and worker auto-memory isolation", async () => {
  const presets = buildClaudeMemMcpConfig({ project: "pi-proj" });
  assert.equal(CLAUDE_MEM_MCP_COMMAND, "npx -y claude-mem@17.18.1 mcp");
  assert.deepEqual(presets.stdio.args, ["-y", "claude-mem@17.18.1", "mcp"]);
  assert.equal(presets.hosted.url, CLAUDE_MEM_HOSTED_MCP_URL);
  assert.equal(presets.hosted.oauthRegisterUrl, CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL);

  const server = await startLoopbackServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/context/semantic") {
      res.end(
        JSON.stringify({
          context: "Prior Pi decision: keep native auto-memory off inside Claude Code workers.",
          count: 1,
          observations: [{ id: 12, project: "pi-proj", obs_type: "decision", title: "Worker isolation" }],
        }),
      );
      return;
    }
    if (req.url.startsWith("/api/timeline")) {
      res.end(JSON.stringify({ observations: [{ id: 12, project: "pi-proj" }] }));
      return;
    }
    if (req.url === "/api/observations/batch") {
      res.end(
        JSON.stringify({
          observations: [
            {
              id: 12,
              project: "pi-proj",
              obs_type: "decision",
              title: "Worker isolation",
              text: "Keep CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 inside workers.",
            },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({}));
  });

  try {
    const fake = makeFakeExtensionApi();
    const attached = attachClaudeMemBridge(fake.api, {
      enabled: true,
      workerUrl: server.url,
      project: "pi-proj",
      allowSave: false,
    });
    assert.equal(attached.attached, true);
    assert.equal(fake.commands.has("claude-code-memory"), true);
    assert.equal(fake.tools.has("claude_mem_recall"), true);
    assert.equal(fake.tools.has("claude_mem_save"), false);

    const beforeHandlers = fake.handlers.get("before_agent_start") ?? [];
    assert.equal(beforeHandlers.length, 1);
    const hookRes = (await beforeHandlers[0]!({
      type: "before_agent_start",
      messageType: "user",
      prompt: "how does pi-claude-code isolate workers?",
      systemPrompt: "BASE_SYSTEM",
    })) as { systemPrompt?: string } | undefined;
    assert.equal(hookRes?.systemPrompt?.includes("BASE_SYSTEM"), true);
    assert.equal(hookRes?.systemPrompt?.includes("<claude-mem-context>"), true);
    assert.equal(hookRes?.systemPrompt?.includes("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"), true);

    const block = formatClaudeMemContextBlock({
      ok: true,
      offline: false,
      usedSemantic: true,
      context: "Summary",
      observations: [],
      observationIds: [],
      search: { observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic: true },
    });
    assert.equal(block?.includes("<claude-mem-context>"), true);
  } finally {
    await server.close();
  }

  // Verify worker child process keeps CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 and CLAUDE_CODE_DISABLE_CLAUDE_MDS=1
  // even when CLAUDE_MEM_ENABLED=true is active in the Pi host environment.
  const root = await mkdtemp(join(tmpdir(), "pi-cmem-worker-"));
  try {
    const envCapturePath = join(root, "worker-env.json");
    const scriptPath = join(root, "fake-claude.mjs");
    await writeFile(
      scriptPath,
      [
        "#!/usr/bin/env node",
        `import { writeFileSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `if (process.argv[2] === "auth" && process.argv[3] === "status") {`,
        `  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "oauth", subscriptionType: "max" }) + "\\n");`,
        `  process.exit(0);`,
        `}`,
        `writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({`,
        `  CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,`,
        `  CLAUDE_CODE_DISABLE_CLAUDE_MDS: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS,`,
        `}));`,
        `const rl = createInterface({ input: process.stdin });`,
        `const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };`,
        `for await (const line of rl) {`,
        `  if (!line.trim()) continue;`,
        `  const frame = JSON.parse(line);`,
        `  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {`,
        `    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { models: [] } } }) + "\\n");`,
        `    continue;`,
        `  }`,
        `  if (frame.type === "user") {`,
        `    for (const event of [`,
        `      { type: "message_start", message: { id: "m1", role: "assistant", content: [], usage } },`,
        `      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },`,
        `      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },`,
        `      { type: "content_block_stop", index: 0 },`,
        `      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },`,
        `      { type: "message_stop" },`,
        `    ]) process.stdout.write(JSON.stringify({ type: "stream_event", event }) + "\\n");`,
        `    process.stdout.write(JSON.stringify({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage } }) + "\\n");`,
        `    process.stdout.write(JSON.stringify({`,
        `      type: "result",`,
        `      subtype: "success",`,
        `      is_error: false,`,
        `      duration_ms: 1,`,
        `      num_turns: 1,`,
        `      result: "ok",`,
        `      usage,`,
        `      user_message_uuids: [frame.uuid],`,
        `    }) + "\\n");`,
        `    break;`,
        `  }`,
        `}`,
      ].join("\n"),
      "utf8",
    );
    await chmod(scriptPath, 0o755);

    await runClaudeRequest({
      model: "claude-sonnet-4-6",
      cwd: root,
      frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }],
      systemPrompt: "sys",
      manifest: [],
      extraBody: {},
      env: {
        PATH: `${join(process.execPath, "..")}:${process.env.PATH ?? ""}`,
        PI_CLAUDE_CODE_COMMAND: scriptPath,
        CLAUDE_MEM_ENABLED: "true",
        CLAUDE_MEM_PROJECT: "pi-proj",
      },
    });
    const captured = JSON.parse(await readFile(envCapturePath, "utf8")) as Record<string, string>;
    assert.equal(captured.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.equal(captured.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
