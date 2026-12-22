/**
 * Detects a conversation history that is rewritten instead of appended between
 * turns, and the prompt-cache rebuild that follows.
 *
 * Pi's history is append-only in normal use, so a turn's messages should start
 * with every message of the previous turn. When they do not, and the cache
 * stops serving what the previous turn had already cached, the usual cause is a
 * message that reached the request but never reached history: every following
 * turn misses from that point on. The warning is emitted once per session,
 * after the same divergence happens on two consecutive turns, so a single
 * branch, edit or compaction does not trigger it.
 *
 * The miss test matters. A rewrite in the middle of a long history still hits
 * the cache for the prefix before it, so `cacheRead` stays large and
 * `cacheWrite` small. Comparing them would only detect a cold cache, which is
 * what a five-minute expiry looks like, not a leak.
 */

import { digest } from "./trace.ts";

/**
 * Fields Pi may update on a stored message without changing what the request
 * carries. Including them would report a rewrite when only bookkeeping moved,
 * so the comparison drops them from the top level of each message. Nested
 * fields keep their names: a tool argument called `model` or `timestamp` is
 * content, and dropping it would hide a real change.
 */
const BOOKKEEPING = new Set([
  "api",
  "cost",
  "diagnostics",
  "durationMs",
  "model",
  "provider",
  "responseId",
  "timestamp",
  "usage",
]);

/**
 * Stable JSON so two messages with the same fields compare equal regardless of
 * key order. `strip` is only true for the message itself, never for its parts.
 * An `undefined` field is dropped, as `JSON.stringify` drops it: a message Pi
 * normalized from an omitted field to an explicit `undefined` still contributes
 * the same bytes to the request.
 */
function encode(value: unknown, strip: boolean): string {
  if (Array.isArray(value)) return `[${value.map((item) => encode(item, false)).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => item !== undefined && !(strip && BOOKKEEPING.has(key)))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${encode(item, false)}`).join(",")}}`;
}

/**
 * Digests of messages already seen, so a long history is not re-serialized on
 * every turn: a thousand messages cost over a hundred milliseconds per turn
 * otherwise, on the reply path, for a diagnostic that usually stays silent.
 *
 * Keyed by the message object, so a message Pi keeps across turns is digested
 * once. Pi replaces a message it edits with a new object, which is digested
 * afresh; a content change made in place on an object seen before would be
 * missed, and the growth rule already excludes in-place edits from the warning.
 * Bookkeeping fields are stripped, so Pi updating them in place is invisible here
 * by design.
 */
const digests = new WeakMap<object, string>();

/** Digest of what a message contributes to the request, ignoring bookkeeping only. */
function historyDigest(message: unknown): string {
  if (typeof message !== "object" || message === null) return digest(encode(message, true));
  const cached = digests.get(message);
  if (cached !== undefined) return cached;
  const value = digest(encode(message, true));
  digests.set(message, value);
  return value;
}

/** Below this total the cache is too small for a miss to mean anything. */
export const MIN_CACHE_TOTAL_TOKENS = 1024;
/** Absorbs breakpoint-boundary jitter, where a turn legitimately reads a little less. */
const MISS_TOLERANCE_TOKENS = 256;
/** Turns of consecutive divergence required before warning. */
export const REQUIRED_DIVERGENCES = 2;
/** Appended turns after which a warning re-arms, so a later episode is reported too. */
export const REARM_AFTER_APPENDS = 10;
/** Remembered sessions; the oldest is dropped, so a busy process stays bounded. */
const MAX_SESSIONS = 64;

interface SessionState {
  messages: string[];
  /** Tokens the previous turn read from or wrote to the cache; a later turn should read this much back. */
  cacheTotal: number;
  /** Consecutive turns whose history diverged while the cache failed to serve the prefix. */
  divergences: number;
  /** Consecutive appended turns, used to re-arm after a healthy stretch. */
  appendedRun: number;
  warned: boolean;
}

const sessions = new Map<string, SessionState>();

function remember(session: string, state: SessionState): void {
  // Re-insert so the map stays ordered from least to most recently seen.
  sessions.delete(session);
  sessions.set(session, state);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

export interface TurnHistory {
  /** Pi's session id; without one turns cannot be compared, so nothing is checked. */
  session?: string;
  /** Pi's messages exactly as the provider received them. */
  messages: unknown[];
  cacheRead?: number;
  cacheWrite?: number;
}

export interface HistoryRewrite {
  /** Index of the first message that differs from the previous turn. */
  firstChanged: number;
  /** Messages in this turn's history. */
  messages: number;
  /** Messages the previous turn carried and this one does not. */
  dropped: number;
  cacheRead: number;
  cacheWrite: number;
}

function commonPrefix(left: string[], right: string[]): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

function number(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Whether a turn read back less of the cache than the previous turn had cached. */
export function cacheRegressed(previousTotal: number, cacheRead: number): boolean {
  return previousTotal >= MIN_CACHE_TOTAL_TOKENS && cacheRead + MISS_TOLERANCE_TOKENS < previousTotal;
}

/**
 * Compare this turn with the previous turn of the same session. Returns the
 * rewrite to warn about, or undefined when the history extended as expected,
 * shrank (an abort or a branch), kept its length (an edit), or the cache still
 * served what the previous turn had cached.
 */
export function observeTurn(history: TurnHistory): HistoryRewrite | undefined {
  const session = history.session?.trim();
  if (!session) return undefined;
  const messages = history.messages.map(historyDigest);
  const cacheRead = number(history.cacheRead);
  const cacheWrite = number(history.cacheWrite);
  const cacheTotal = cacheRead + cacheWrite;
  const previous = sessions.get(session);
  if (!previous) {
    remember(session, { messages, cacheTotal, divergences: 0, appendedRun: 0, warned: false });
    return undefined;
  }

  const common = commonPrefix(previous.messages, messages);
  const appended = common === previous.messages.length;
  // A shrunken history that is still a prefix of the previous one is a branch
  // or a revert, not a rewrite.
  const truncated = common === messages.length;
  const dropped = previous.messages.length - common;
  // An edit replaces the last message and sends the same count again; a leaked
  // or rewritten message is followed by the reply and the next prompt, so the
  // count grows. Compaction replaces everything, so `common` stays 0.
  const grew = messages.length > previous.messages.length;
  const diverged = !appended && !truncated && common > 0 && grew;
  // The cache did not serve what the previous turn had cached, so the rewrite
  // cost a rebuild rather than only a fresh tail.
  const missed = cacheRegressed(previous.cacheTotal, cacheRead);
  const divergences = diverged && missed ? previous.divergences + 1 : 0;
  const appendedRun = appended ? previous.appendedRun + 1 : 0;
  const warned = previous.warned && appendedRun < REARM_AFTER_APPENDS;
  const warn = !warned && divergences >= REQUIRED_DIVERGENCES;
  remember(session, { messages, cacheTotal, divergences, appendedRun, warned: warned || warn });
  if (!warn) return undefined;
  return { firstChanged: common, messages: messages.length, dropped, cacheRead, cacheWrite };
}

/** Human-readable form of a rewrite, phrased as what was observed. */
export function describeHistoryRewrite(rewrite: HistoryRewrite): string {
  return (
    `Claude Code prompt cache: Pi's history was rewritten between turns, not appended — ` +
    `from message ${rewrite.firstChanged} of ${rewrite.messages}, ${rewrite.dropped} message(s) ` +
    `no longer match what the previous request carried. This turn wrote ${rewrite.cacheWrite} ` +
    `cache tokens and read back only ${rewrite.cacheRead}, so the following prompt cannot be cached from that ` +
    "point. That happens when a message reaches the request but never reaches history, for " +
    "example when an extension injects it per request. Set PI_CLAUDE_CODE_TRACE_DIR to diff " +
    "consecutive requests."
  );
}

/** How many sessions are tracked, so boundedness can be asserted. Tests only. */
export function trackedSessionCount(): number {
  return sessions.size;
}

/** Forget every tracked session. Tests only. */
export function resetHistoryWatch(): void {
  sessions.clear();
}
