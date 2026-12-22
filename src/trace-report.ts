/**
 * Reads a `PI_CLAUDE_CODE_TRACE_DIR` back and summarizes it.
 *
 * The trace records only digests, counts and cache_control positions, so this
 * report shows shape and position, never content: per session, how much of the
 * prompt the cache served, which turn first changed history instead of
 * appending to it, and where cache breakpoints moved. That is what makes a
 * cache miss diagnosable after the fact instead of guessed. It also replays the
 * cache-rewrite warning's rule over the recorded turns, so a real session shows
 * where that warning would have fired, and where it stayed silent.
 *
 * Run with `npm run trace:report`, or point it at a directory:
 * `node src/trace-report.ts /path/to/trace`.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheRegressed, REARM_AFTER_APPENDS, REQUIRED_DIVERGENCES } from "./cache-watch.ts";
import { TRACE_DIR_ENV, type RequestShape, type TurnTrace } from "./trace.ts";

/** How a turn's forwarded history relates to the previous turn of the same session. */
export type HistoryChange = "first" | "appended" | "truncated" | "changed";

export interface TurnEvent {
  /** 1-based position of the turn within its session. */
  turn: number;
  at: string;
  outcome: "ok" | "error";
  /** Messages in the forwarded request. */
  messages: number;
  change: HistoryChange;
  /** Index of the first message that differs from the previous turn. */
  firstChanged?: number;
  /** Messages the previous turn carried and this turn does not. */
  dropped?: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * This turn read back less of the cache than the previous turn had cached,
   * which is what a rewrite costs. Mirrors the warning's own test.
   */
  missed: boolean;
  /** Cache breakpoints that appeared or vanished since the previous turn. */
  breakpointsAdded?: string[];
  breakpointsRemoved?: string[];
  toolsFrom?: number;
  tools?: number;
  errorType?: string;
  /**
   * The cache-rewrite warning would report this turn. A prediction: the warning
   * compares Pi's messages with bookkeeping fields stripped, while a trace holds
   * the bodies that reached the wire, so a divergence at the very start of a
   * message is the one shape that can read differently.
   */
  predictedWarning?: boolean;
}

export interface SessionReport {
  id: string;
  turns: number;
  cacheRead: number;
  cacheWrite: number;
  /** Turns whose history changed instead of appending. */
  changedTurns: number;
  /** Turns that failed to read back what the previous turn had cached. */
  missedTurns: number;
  /** Turns worth printing: history changed, cache missed, or a breakpoint moved. */
  notableTurns: number;
  /** Turns the cache-rewrite warning would have reported, in order. */
  predictedWarnings: number[];
  events: TurnEvent[];
}

export interface TraceReport {
  directory: string;
  files: number;
  turns: number;
  unreadableLines: number;
  sessions: SessionReport[];
}

const FIRST_CHANGE: HistoryChange = "first";

function number(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The request body that actually reached Anthropic, falling back to what Claude Code sent. */
function forwarded(entry: TurnTrace): RequestShape | undefined {
  return entry.forwarded ?? entry.request;
}

/** Compare two consecutive request shapes: append, truncation, or a rewrite. */
function compareHistory(
  previous: RequestShape,
  current: RequestShape,
): { change: HistoryChange; firstChanged?: number; dropped?: number } {
  const limit = Math.min(previous.prefixes.length, current.prefixes.length);
  let common = 0;
  while (common < limit && previous.prefixes[common] === current.prefixes[common]) common += 1;

  if (common === previous.prefixes.length) return { change: "appended" };
  if (common === current.prefixes.length) {
    return { change: "truncated", firstChanged: common, dropped: previous.messages.length - common };
  }
  return { change: "changed", firstChanged: common, dropped: previous.messages.length - common };
}

/**
 * A turn worth printing: history changed, the cache missed, a breakpoint moved
 * in either direction, the tool set changed, or the turn failed. Every one of
 * those is what makes a cache miss diagnosable, and the renderer prints all of
 * them, so none may be filtered out here.
 */
function notable(event: TurnEvent): boolean {
  return (
    event.change !== "appended" ||
    event.missed ||
    event.outcome === "error" ||
    event.tools !== undefined ||
    Boolean(event.breakpointsAdded?.length) ||
    Boolean(event.breakpointsRemoved?.length)
  );
}

function missing(from: string[], to: string[]): { added: string[]; removed: string[] } {
  const before = new Set(from);
  const after = new Set(to);
  return {
    added: to.filter((item) => !before.has(item)),
    removed: from.filter((item) => !after.has(item)),
  };
}

/** Build one session report from its turns in recorded order. */
function summarize(id: string, entries: TurnTrace[]): SessionReport {
  const events: TurnEvent[] = [];
  let previous: RequestShape | undefined;
  let previousCache = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  // The warning's own state machine, replayed over recorded turns.
  let divergences = 0;
  let appendedRun = 0;
  let warned = false;
  const predictedWarnings: number[] = [];

  entries.forEach((entry, index) => {
    const shape = forwarded(entry);
    const usage = entry.response.usage;
    const read = number(usage?.cacheRead);
    const write = number(usage?.cacheWrite);
    cacheRead += read;
    cacheWrite += write;

    const event: TurnEvent = {
      turn: index + 1,
      at: entry.at,
      // A line written by an older version, or by a tool other than this trace,
      // can omit the outcome; treat it as a turn that succeeded.
      outcome: entry.outcome === "error" ? "error" : "ok",
      messages: shape?.messages.length ?? 0,
      change: FIRST_CHANGE,
      cacheRead: read,
      cacheWrite: write,
      missed: cacheRegressed(previousCache, read),
      ...(entry.response.errorType ? { errorType: entry.response.errorType } : {}),
    };

    if (previous && shape) {
      Object.assign(event, compareHistory(previous, shape));
      const moved = missing(previous.cacheBreakpoints, shape.cacheBreakpoints);
      if (moved.added.length) event.breakpointsAdded = moved.added;
      if (moved.removed.length) event.breakpointsRemoved = moved.removed;
      if (previous.tools.count !== shape.tools.count) {
        event.toolsFrom = previous.tools.count;
        event.tools = shape.tools.count;
      }
    }
    // The live warning only ever sees successful turns: an error turn never
    // reaches `observeTurn`, so replaying one into the state machine would
    // predict warnings the warning itself could not have emitted. The diff is
    // still taken against the last observed turn, which is the baseline both use.
    if (event.outcome === "ok") {
      // A leaked message is followed by the reply and the next prompt, so the
      // history grows while failing to extend the previous one.
      const diverged =
        event.change === "changed" &&
        (event.firstChanged ?? 0) > 0 &&
        previous !== undefined &&
        event.messages > previous.messages.length;
      divergences = diverged && event.missed ? divergences + 1 : 0;
      appendedRun = event.change === "appended" ? appendedRun + 1 : 0;
      const suppressed = warned && appendedRun < REARM_AFTER_APPENDS;
      const warn = !suppressed && divergences >= REQUIRED_DIVERGENCES;
      warned = suppressed || warn;
      if (warn) {
        event.predictedWarning = true;
        predictedWarnings.push(event.turn);
      }
      if (shape) previous = shape;
      previousCache = read + write;
    }
    events.push(event);
  });

  return {
    id,
    turns: events.length,
    cacheRead,
    cacheWrite,
    changedTurns: events.filter((event) => event.change === "changed").length,
    missedTurns: events.filter((event) => event.missed).length,
    // The first turn has nothing to compare against, so it never counts as notable.
    notableTurns: events.filter((event, index) => index > 0 && notable(event)).length,
    predictedWarnings,
    events,
  };
}

/**
 * Whether a parsed line is a turn this report can compare. A trace file is
 * append-only and can be truncated mid-write, so a line can parse as JSON and
 * still not be a turn; those count as unreadable rather than throwing out of a
 * diagnostic report.
 */
function isTurnTrace(value: unknown): value is TurnTrace {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<TurnTrace>;
  if (typeof candidate.at !== "string") return false;
  if (candidate.sessionId !== undefined && typeof candidate.sessionId !== "string") return false;
  return typeof candidate.response === "object" && candidate.response !== null;
}

/** Read every trace file in a directory and group its turns by session. */
export async function readTrace(directory: string): Promise<TraceReport> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith(".jsonl")).sort();
  } catch {
    return { directory, files: 0, turns: 0, unreadableLines: 0, sessions: [] };
  }

  const grouped = new Map<string, TurnTrace[]>();
  let turns = 0;
  let unreadableLines = 0;

  for (const name of names) {
    const text = await readFile(join(directory, name), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        unreadableLines += 1;
        continue;
      }
      if (!isTurnTrace(parsed)) {
        unreadableLines += 1;
        continue;
      }
      // Without a session id turns cannot be compared, so the file stands in for one.
      const key = parsed.sessionId?.trim() || `file:${name}`;
      const list = grouped.get(key) ?? [];
      list.push(parsed);
      grouped.set(key, list);
      turns += 1;
    }
  }

  // Turns are appended per turn, but several workers can share a directory.
  const sessions = [...grouped.entries()]
    .map(([id, entries]) => summarize(id, entries.sort((left, right) => left.at.localeCompare(right.at))))
    .sort((left, right) => right.turns - left.turns);

  return { directory, files: names.length, turns, unreadableLines, sessions };
}

function amount(value: number): string {
  return value.toLocaleString("en-US");
}

function reuse(report: SessionReport): string {
  const total = report.cacheRead + report.cacheWrite;
  if (total === 0) return "no cache accounting";
  return `${Math.round((report.cacheRead / total) * 100)}% reused`;
}

/**
 * One line per session, then one line per notable turn: history changed, the
 * cache missed, a breakpoint or the tool set moved, or the turn failed.
 */
export function renderReport(report: TraceReport): string {
  const lines: string[] = [];
  if (report.files === 0) {
    return `No trace files in ${report.directory}.\nSet ${TRACE_DIR_ENV} to a directory and run a session.`;
  }

  lines.push(
    `${report.directory}: ${report.files} file(s), ${report.turns} turn(s)` +
      (report.unreadableLines ? `, ${report.unreadableLines} unreadable line(s)` : ""),
  );

  for (const session of report.sessions) {
    lines.push("");
    lines.push(
      `session ${session.id}: ${session.turns} turn(s), cache read ${amount(session.cacheRead)}, ` +
        `write ${amount(session.cacheWrite)} (${reuse(session)})`,
    );
    if (session.predictedWarnings.length) {
      lines.push(
        `  the cache-rewrite warning would have fired on turn(s) ${session.predictedWarnings.join(", ")}`,
      );
    }
    if (session.notableTurns === 0) {
      lines.push("  history appended every turn; cache rebuilt only where expected");
      continue;
    }
    for (const event of session.events) {
      if (event.turn === 1 || !notable(event)) continue;
      const parts = [
        `  t${event.turn}`,
        event.at,
        event.change,
        ...(event.firstChanged !== undefined ? [`at message ${event.firstChanged} of ${event.messages}`] : []),
        ...(event.dropped ? [`dropped ${event.dropped}`] : []),
        `cache ${amount(event.cacheWrite)}w/${amount(event.cacheRead)}r`,
        ...(event.missed ? ["cache missed"] : []),
        ...(event.predictedWarning ? ["warning"] : []),
        ...(event.outcome === "error" ? [`error${event.errorType ? `:${event.errorType}` : ""}`] : []),
        ...(event.tools !== undefined ? [`tools ${event.toolsFrom}->${event.tools}`] : []),
        ...(event.breakpointsAdded?.length ? [`breakpoints +${event.breakpointsAdded.length}`] : []),
        ...(event.breakpointsRemoved?.length ? [`breakpoints -${event.breakpointsRemoved.length}`] : []),
      ];
      lines.push(parts.join("  "));
    }
  }

  lines.push("");
  lines.push(
    "A turn marked `changed` where the cache also missed is the shape the cache-rewrite " +
      "warning reports: history was rewritten rather than appended. The predicted warnings " +
      "apply the warning's own rule and thresholds to these turns, so a turn that was close " +
      "to the tolerance is visible here without waiting for the warning itself. It is a " +
      "prediction: the warning compares Pi's messages with bookkeeping fields stripped, " +
      "while a trace holds the bodies that reached the wire.",
  );
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(
      `Summarize a Claude Code request trace.\n\n` +
        `  node src/trace-report.ts [directory] [--json]\n\n` +
        `The directory defaults to ${TRACE_DIR_ENV}. Only digests, counts and\n` +
        `cache_control positions are read; the trace holds no message content.`,
    );
    return 0;
  }
  const flags = argv.filter((arg) => arg.startsWith("-"));
  const unknown = flags.filter((flag) => flag !== "--json");
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(", ")}`);
    return 2;
  }
  const directory = argv.find((arg) => !arg.startsWith("-"))?.trim() ?? process.env[TRACE_DIR_ENV]?.trim();
  if (!directory) {
    console.error(`No trace directory given and ${TRACE_DIR_ENV} is not set.`);
    return 2;
  }

  const report = await readTrace(directory);
  console.log(flags.includes("--json") ? JSON.stringify(report, null, 2) : renderReport(report));
  return 0;
}

// `import.meta.main` needs a newer Node than this package supports, so compare paths.
const invoked = process.argv[1];
if (invoked && resolve(invoked) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
