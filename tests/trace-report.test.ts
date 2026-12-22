import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readTrace, renderReport } from "../src/trace-report.ts";
import { digest, type RequestShape, type UsageTrace } from "../src/trace.ts";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../src/trace-report.ts", import.meta.url));

/** Request shape for a history of `labels`, standing in for message content. */
function shape(labels: string[], breakpoints: string[] = [], tools = 2): RequestShape {
  const prefixes: string[] = [];
  const messages = labels.map((label, index) => {
    prefixes.push(digest(labels.slice(0, index + 1)));
    return { role: index % 2 === 0 ? "user" : "assistant", digest: digest(label) };
  });
  return {
    digest: digest(labels),
    keys: ["messages"],
    system: { blocks: 1, length: 20, digest: digest("system") },
    tools: { count: tools, digest: digest(tools) },
    messages,
    prefixes,
    cacheBreakpoints: breakpoints,
  };
}

function line(
  at: string,
  labels: string[] | undefined,
  usage: UsageTrace = {},
  extra: { sessionId?: string; breakpoints?: string[]; tools?: number } = {},
): string {
  return JSON.stringify({
    at,
    ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
    continuation: false,
    durationMs: 5,
    outcome: "ok",
    request: labels ? shape(labels, extra.breakpoints, extra.tools) : undefined,
    response: { status: 200, complete: true, usage },
  });
}

async function root(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-claude-code-report-"));
}

test("classifies appended, rewritten and truncated histories per session", async () => {
  const directory = await root();
  try {
    const lines = [
      line("2026-12-18T10:00:00.000Z", ["a"], { cacheWrite: 5000 }, { sessionId: "s1" }),
      // Warm: reads back nearly everything the previous turn cached.
      line("2026-12-18T10:00:01.000Z", ["a", "b"], { cacheRead: 4900, cacheWrite: 300 }, { sessionId: "s1" }),
      // A rewrite in the middle still hits the prefix, but only that prefix.
      line("2026-12-18T10:00:02.000Z", ["a", "x", "c"], { cacheRead: 100, cacheWrite: 4096 }, { sessionId: "s1" }),
      line("2026-12-18T10:00:03.000Z", ["a"], { cacheRead: 50 }, { sessionId: "s1" }),
    ];
    await writeFile(join(directory, "trace-1.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const report = await readTrace(directory);
    assert.equal(report.files, 1);
    assert.equal(report.turns, 4);
    assert.equal(report.unreadableLines, 0);
    assert.equal(report.sessions.length, 1);

    const session = report.sessions[0]!;
    assert.equal(session.id, "s1");
    assert.equal(session.turns, 4);
    assert.equal(session.cacheRead, 5050);
    assert.equal(session.cacheWrite, 9396);
    assert.deepEqual(
      session.events.map((event) => event.change),
      ["first", "appended", "changed", "truncated"],
    );

    const [, appended, changed, truncated] = session.events;
    assert.equal(appended!.firstChanged, undefined);
    // A warm append read back what the previous turn cached, so nothing was lost.
    assert.equal(appended!.missed, false);
    // A rewrite in the middle of the history still misses everything after it.
    assert.equal(changed!.firstChanged, 1);
    assert.equal(changed!.dropped, 1);
    assert.equal(changed!.messages, 3);
    assert.equal(changed!.missed, true);
    assert.equal(truncated!.dropped, 2);
    assert.equal(session.changedTurns, 1);
    assert.equal(session.missedTurns, 2);
    // The rewrite and the truncation; the warm append neither changed history nor missed.
    assert.equal(session.notableTurns, 2);

    const text = renderReport(report);
    assert.match(text, /session s1: 4 turn\(s\), cache read 5,050, write 9,396 \(35% reused\)/u);
    assert.match(text, /t3 {2}2026-12-18T10:00:02\.000Z {2}changed {2}at message 1 of 3 {2}dropped 1 {2}cache 4,096w\/100r {2}cache missed/u);
    // A warm append is not interesting, so it stays out of the detail.
    assert.doesNotMatch(text, /t2 {2}/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("predicts where the cache-rewrite warning would have fired", async () => {
  const directory = await root();
  try {
    const lines = [
      // A warm, growing history whose tail keeps being rewritten: the shape the
      // warning exists to report, and the one a reads-against-writes rule misses.
      line("2026-12-18T11:00:00.000Z", ["a"], { cacheWrite: 5000 }, { sessionId: "warm" }),
      line("2026-12-18T11:00:01.000Z", ["a", "b"], { cacheRead: 4900, cacheWrite: 300 }, { sessionId: "warm" }),
      line("2026-12-18T11:00:02.000Z", ["a", "x", "c"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "warm" }),
      line("2026-12-18T11:00:03.000Z", ["a", "y", "c", "e"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "warm" }),
      // A healthy append does not re-arm yet, so this divergence stays quiet.
      line("2026-12-18T11:00:04.000Z", ["a", "y", "c", "e", "f"], { cacheRead: 4100, cacheWrite: 100 }, { sessionId: "warm" }),
      line("2026-12-18T11:00:05.000Z", ["a", "z", "c", "e", "f", "g"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "warm" }),
    ];
    await writeFile(join(directory, "trace-1.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const report = await readTrace(directory);
    const session = report.sessions[0]!;
    // Reported on the second divergent turn, then suppressed by the warning being
    // emitted once per session until a healthy stretch re-arms it.
    assert.deepEqual(session.predictedWarnings, [4]);
    assert.equal(session.events[3]!.predictedWarning, true);
    assert.equal(session.events[5]!.predictedWarning, undefined);

    const text = renderReport(report);
    assert.match(text, /the cache-rewrite warning would have fired on turn\(s\) 4/u);
    assert.match(text, /t4 .*warning/u);
    assert.doesNotMatch(text, /t6 .*warning/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("predicts no warning for an appended session or a single divergence", async () => {
  const directory = await root();
  try {
    const lines = [
      line("2026-12-18T12:00:00.000Z", ["a"], { cacheWrite: 5000 }, { sessionId: "append" }),
      line("2026-12-18T12:00:01.000Z", ["a", "b"], { cacheRead: 4900, cacheWrite: 300 }, { sessionId: "append" }),
      line("2026-12-18T12:00:02.000Z", ["a", "b", "c"], { cacheRead: 5100, cacheWrite: 200 }, { sessionId: "append" }),
      // One divergence, then back to appending: a branch or an edit, not a leak.
      line("2026-12-18T13:00:00.000Z", ["a"], { cacheWrite: 5000 }, { sessionId: "once" }),
      line("2026-12-18T13:00:01.000Z", ["a", "x", "b"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "once" }),
      line("2026-12-18T13:00:02.000Z", ["a", "x", "b", "c"], { cacheRead: 4050, cacheWrite: 100 }, { sessionId: "once" }),
    ];
    await writeFile(join(directory, "trace-1.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const report = await readTrace(directory);
    for (const session of report.sessions) assert.deepEqual(session.predictedWarnings, [], session.id);
    assert.doesNotMatch(renderReport(report), /would have fired/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports breakpoint and tool drift instead of hiding it", async () => {
  const directory = await root();
  try {
    await writeFile(
      join(directory, "trace.jsonl"),
      [
        line("2026-12-18T10:00:00.000Z", ["a"], {}, { sessionId: "s", breakpoints: ["system[0]:ephemeral"] }),
        line("2026-12-18T10:00:01.000Z", ["a", "b"], {}, { sessionId: "s", breakpoints: ["system[0]:1h"] }),
      ].join("\n"),
      "utf8",
    );
    const report = await readTrace(directory);
    const event = report.sessions[0]!.events[1]!;
    assert.deepEqual(event.breakpointsAdded, ["system[0]:1h"]);
    assert.deepEqual(event.breakpointsRemoved, ["system[0]:ephemeral"]);
    // Breakpoint drift alone is worth printing: it decides whether the cache can be reused.
    assert.equal(report.sessions[0]!.notableTurns, 1);
    assert.match(renderReport(report), /breakpoints \+1 {2}breakpoints -1/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("orders turns by time across files and groups them by session", async () => {
  const directory = await root();
  try {
    // Two workers writing at once: one session spans both files.
    await writeFile(
      join(directory, "trace-a.jsonl"),
      `${line("2026-12-18T10:00:02.000Z", ["a", "b", "c"], {}, { sessionId: "late" })}\n`,
      "utf8",
    );
    await writeFile(
      join(directory, "trace-b.jsonl"),
      [
        line("2026-12-18T10:00:00.000Z", ["a"], {}, { sessionId: "late" }),
        line("2026-12-18T10:00:01.000Z", ["a", "b"], {}, { sessionId: "late" }),
        line("2026-12-18T10:00:03.000Z", ["only"], {}, { sessionId: "short" }),
        line("2026-12-18T10:00:04.000Z", ["no", "session"]),
      ].join("\n"),
      "utf8",
    );
    // Not a trace file, and a corrupt line inside one that is.
    await writeFile(join(directory, "notes.txt"), "ignore me", "utf8");
    await writeFile(join(directory, "trace-c.jsonl"), "{\"at\":\n", "utf8");

    const report = await readTrace(directory);
    assert.equal(report.files, 3);
    assert.equal(report.turns, 5);
    assert.equal(report.unreadableLines, 1);
    assert.deepEqual(
      report.sessions.map((session) => [session.id, session.turns]),
      [
        ["late", 3],
        ["short", 1],
        ["file:trace-b.jsonl", 1],
      ],
    );
    // The late file's turn sorts after both of its predecessors in the other file.
    assert.deepEqual(
      report.sessions[0]!.events.map((event) => event.change),
      ["first", "appended", "appended"],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a trace without message shapes still reports its turns", async () => {
  const directory = await root();
  try {
    await writeFile(
      join(directory, "trace.jsonl"),
      `${JSON.stringify({
        at: "2026-12-18T10:00:00.000Z",
        sessionId: "s",
        continuation: false,
        durationMs: 1,
        outcome: "error",
        error: "boom",
        response: { status: 500, complete: false, errorType: "api_error" },
        relay: { denials: 0, upstreamFailed: true },
      })}\n`,
      "utf8",
    );
    const report = await readTrace(directory);
    const event = report.sessions[0]!.events[0]!;
    assert.equal(event.messages, 0);
    assert.equal(event.change, "first");
    assert.equal(event.errorType, "api_error");
    assert.equal(event.missed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an empty or missing directory says so instead of failing", async () => {
  const directory = await root();
  try {
    const empty = await readTrace(directory);
    assert.deepEqual(empty, { directory, files: 0, turns: 0, unreadableLines: 0, sessions: [] });
    assert.match(renderReport(empty), /No trace files/u);

    const missing = join(directory, "nope");
    assert.equal((await readTrace(missing)).files, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the command prints a report and refuses to run without a directory", async () => {
  const directory = await root();
  try {
    await writeFile(
      join(directory, "trace.jsonl"),
      [
        line("2026-12-18T10:00:00.000Z", ["a"], { cacheWrite: 2000 }, { sessionId: "s" }),
        line("2026-12-18T10:00:01.000Z", ["a", "b"], { cacheRead: 100 }, { sessionId: "s" }),
      ].join("\n"),
      "utf8",
    );

    const json = await run(process.execPath, [script, directory, "--json"]);
    const parsed = JSON.parse(json.stdout) as { turns: number; sessions: Array<{ id: string }> };
    assert.equal(parsed.turns, 2);
    assert.equal(parsed.sessions[0]!.id, "s");

    const text = await run(process.execPath, [script, directory]);
    assert.match(text.stdout, /session s: 2 turn\(s\)/u);

    const noDirectory = await run(process.execPath, [script], {
      env: { ...process.env, PI_CLAUDE_CODE_TRACE_DIR: "" },
    }).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: error.stderr ?? "" }),
    );
    assert.equal(noDirectory.code, 2);
    assert.match(noDirectory.stderr, /PI_CLAUDE_CODE_TRACE_DIR is not set/u);

    const badFlag = await run(process.execPath, [script, directory, "--nope"]).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: error.stderr ?? "" }),
    );
    assert.equal(badFlag.code, 2);
    assert.match(badFlag.stderr, /Unknown option: --nope/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("prints added breakpoints, tool drift and failed turns", async () => {
  const directory = await root();
  try {
    const lines = [
      line("2026-12-18T10:00:00.000Z", ["a"], { cacheRead: 4000, cacheWrite: 100 }, { sessionId: "s" }),
      // Appended and served from cache, but a breakpoint appeared: that decides
      // whether the next turn can reuse the cache at all, so it must be printed.
      line("2026-12-18T10:00:01.000Z", ["a", "b"], { cacheRead: 4000, cacheWrite: 100 }, {
        sessionId: "s",
        breakpoints: ["system[0]:ephemeral"],
      }),
      // Appended and cached, but the tool set changed.
      line("2026-12-18T10:00:02.000Z", ["a", "b", "c"], { cacheRead: 4000, cacheWrite: 100 }, {
        sessionId: "s",
        breakpoints: ["system[0]:ephemeral"],
        tools: 3,
      }),
      // A failed turn appends nothing, so it reports neither a change nor a miss.
      JSON.stringify({
        at: "2026-12-18T10:00:03.000Z",
        sessionId: "s",
        continuation: false,
        durationMs: 1,
        outcome: "error",
        error: { kind: "upstream", digest: digest("boom"), length: 4 },
        response: { status: 500, complete: false, errorType: "api_error" },
        relay: { denials: 0, upstreamFailed: true },
      }),
    ];
    await writeFile(join(directory, "trace.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const report = await readTrace(directory);
    const session = report.sessions[0]!;
    assert.deepEqual(
      session.events.map((event) => event.change),
      ["first", "appended", "appended", "first"],
    );
    assert.equal(session.notableTurns, 3);
    const text = renderReport(report);
    assert.match(text, /breakpoints \+1/u);
    assert.match(text, /tools 2->3/u);
    assert.match(text, /error:api_error/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("counts non-turn lines instead of failing the report", async () => {
  const directory = await root();
  try {
    // A trace is append-only, so a killed process can leave a half-written
    // line; a different tool can leave a JSON line that is not a turn.
    await writeFile(
      join(directory, "trace.jsonl"),
      [
        "null",
        "{}",
        "[]",
        JSON.stringify({ at: 5, response: {} }),
        JSON.stringify({ at: "2026-12-18T10:00:00.000Z" }),
        JSON.stringify({ at: "2026-12-18T10:00:01.000Z", response: {} }),
      ].join("\n"),
      "utf8",
    );

    const report = await readTrace(directory);
    assert.equal(report.unreadableLines, 5);
    assert.equal(report.turns, 1);
    assert.equal(report.sessions[0]!.events[0]!.outcome, "ok");
    assert.match(renderReport(report), /5 unreadable line\(s\)/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed turn does not feed the warning's state machine", async () => {
  const directory = await root();
  try {
    // The live warning only runs on a successful turn, so a failed divergence
    // must not count toward the two that trigger it.
    const lines = [
      line("2026-12-18T10:00:00.000Z", ["a", "b"], { cacheWrite: 5000 }, { sessionId: "s" }),
      line("2026-12-18T10:00:01.000Z", ["a", "x", "c"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "s" }),
      // The turn fails with a divergent request, which the live warning never
      // sees because streamClaudeCode only reaches observeTurn on success.
      JSON.stringify({
        at: "2026-12-18T10:00:02.000Z",
        sessionId: "s",
        continuation: false,
        durationMs: 1,
        outcome: "error",
        request: shape(["a", "z", "c", "e"]),
        response: { status: 200, complete: false, usage: { cacheRead: 100, cacheWrite: 4000 } },
        relay: { denials: 0, upstreamFailed: false },
      }),
      line("2026-12-18T10:00:03.000Z", ["a", "y", "c", "e"], { cacheRead: 100, cacheWrite: 4000 }, { sessionId: "s" }),
    ];
    await writeFile(join(directory, "trace.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const report = await readTrace(directory);
    // Counting the failed turn would name turn 3, which the warning cannot have
    // seen; the second counted divergence is turn 4.
    assert.deepEqual(report.sessions[0]!.predictedWarnings, [4]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
