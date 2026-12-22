/**
 * Generated tests for the history-rewrite warning.
 *
 * The committed example tests pin one scenario each with one pair of cache
 * numbers. What they cannot say is whether some other pair flips the decision,
 * which is the actual risk in a heuristic like this: a real five-minute expiry,
 * an abort, or a media-pruned turn landing on the wrong side of a threshold.
 * These tests check the documented guarantees over many sequences and over
 * boundary-heavy cache numbers instead of restating the implementation.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { observeTurn, resetHistoryWatch, trackedSessionCount } from "../src/cache-watch.ts";

test.beforeEach(() => resetHistoryWatch());

type Block = { type: "text"; text: string };
type Message = {
  role: "system" | "user" | "assistant";
  content: Block[];
  timestamp: number;
  usage?: { input: number; output: number };
  cost?: number;
};
type Shape = "append" | "bookkeeping" | "truncate" | "edit" | "compact" | "leak";

/** Deterministic PRNG so a failure is reproducible from its printed seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
const between = (next: () => number, low: number, high: number): number =>
  low + Math.floor(next() * (high - low + 1));

const text = (value: string): Message => ({ role: "user", content: [{ type: "text", text: value }], timestamp: 0 });
const reply = (value: string): Message => ({ role: "assistant", content: [{ type: "text", text: value }], timestamp: 0 });
const base = (): Message[] => [{ role: "system", content: [{ type: "text", text: "system" }], timestamp: 0 }, text("m0")];

/**
 * A message that reached the request without reaching history. The text is
 * unique per insertion: two identical injected messages at the same index would
 * match, and the first true difference would be later than the insert point.
 */
const injected = (history: readonly Message[]): Message => text(`injected-${history.length}`);

/**
 * Cache numbers chosen for the boundaries rather than uniformly: a cache total
 * below the floor, exactly at it, and reads just under the previous total, at
 * it, and above it.
 */
function cachePair(next: () => number, previousTotal?: number): { cacheRead: number; cacheWrite: number } {
  const totals = [0, 1, 255, 256, 257, 1023, 1024, 1025, 4000, 10_000];
  const total = previousTotal ?? pick(next, totals);
  const reads = [0, 1, 255, 256, 257, total - 257, total - 256, total - 255, total, total + 50, total + 4000];
  const cacheRead = Math.max(0, pick(next, reads.filter((value) => value >= 0)));
  return { cacheRead, cacheWrite: Math.max(0, total - Math.min(cacheRead, total)) };
}

/** Apply one turn shape to a history, reporting what the resulting rewrite is. */
function applyShape(
  next: () => number,
  shape: Shape,
  previous: Message[],
  appended: Message[],
): { messages: Message[]; firstChanged: number; dropped: number } {
  const appendedTail = [...appended, reply(`r${previous.length}`), text(`u${previous.length}`)];
  switch (shape) {
    case "append":
      return { messages: [...previous, ...appendedTail], firstChanged: -1, dropped: 0 };
    case "bookkeeping": {
      // Pi updates stored messages without changing what the request carries.
      const restamped = previous.map((message, index) => ({
        ...message,
        timestamp: index + 100,
        usage: { input: index, output: index * 2 },
        cost: index / 3,
      }));
      return { messages: [...restamped, ...appendedTail], firstChanged: -1, dropped: 0 };
    }
    case "truncate": {
      const keep = between(next, 1, Math.max(1, previous.length - 1));
      return { messages: previous.slice(0, keep), firstChanged: -1, dropped: 0 };
    }
    case "edit": {
      // An edit replaces the last message and resends the same count.
      const edited = [...previous];
      edited[edited.length - 1] = text(`edited-${previous.length}`);
      return { messages: edited, firstChanged: -1, dropped: 0 };
    }
    case "compact":
      return { messages: [...base(), reply("summary")], firstChanged: -1, dropped: 0 };
    case "leak": {
      const at = between(next, 1, Math.max(1, previous.length - 1));
      return {
        messages: [...previous.slice(0, at), injected(previous), ...previous.slice(at), ...appendedTail],
        firstChanged: at,
        dropped: previous.length - at,
      };
    }
  }
}

const BENIGN: readonly Shape[] = ["append", "bookkeeping", "truncate", "edit", "compact"];
const SCENARIOS = 250;
const TURNS = 8;

test("benign turn shapes never warn, whatever the cache numbers say", () => {
  for (let seed = 1; seed <= SCENARIOS; seed += 1) {
    resetHistoryWatch();
    const next = random(seed);
    let history: Message[] = [...base(), reply("r0"), text("u0")];
    const shapes: Shape[] = [];
    for (let turn = 0; turn < TURNS; turn += 1) {
      const shape = pick(next, BENIGN);
      shapes.push(shape);
      const applied = applyShape(next, shape, history, []);
      const warned = observeTurn({ session: "s", messages: applied.messages, ...cachePair(next) });
      assert.equal(
        warned,
        undefined,
        `seed ${seed}, turns ${shapes.join(",")}: a ${shape} turn warned (${JSON.stringify(warned)})`,
      );
      // A truncated history can only be extended from where it now is.
      history = applied.messages;
    }
  }
});

test("a history whose cache was fully served never warns, even when rewritten", () => {
  for (let seed = 1; seed <= SCENARIOS; seed += 1) {
    resetHistoryWatch();
    const next = random(seed);
    let history: Message[] = [...base(), reply("r0"), text("u0")];
    let cacheTotal = between(next, 0, 20_000);
    for (let turn = 0; turn < TURNS; turn += 1) {
      const applied = applyShape(next, "leak", history, []);
      // Every turn reads back at least what the previous turn had cached.
      const cacheRead = cacheTotal;
      const cacheWrite = between(next, 0, 500);
      const warned = observeTurn({ session: "s", messages: applied.messages, cacheRead, cacheWrite });
      assert.equal(
        warned,
        undefined,
        `seed ${seed}, turn ${turn}: read ${cacheRead} of ${cacheTotal} cached tokens and still warned`,
      );
      cacheTotal = cacheRead + cacheWrite;
      history = applied.messages;
    }
  }
});

test("a rewritten warm history is reported once, with the numbers it observed", () => {
  for (let seed = 1; seed <= SCENARIOS; seed += 1) {
    resetHistoryWatch();
    const next = random(seed);
    let history: Message[] = [...base(), reply("r0"), text("u0")];
    // A rewrite after the break keeps the prefix before it reusable and
    // rewrites only the tail. So a leaking turn reads a large warm prefix and
    // writes a smaller tail: the case a `cacheRead < cacheWrite` rule cannot
    // see, because the read is the larger number.
    const prefix = between(next, 4000, 12_000);
    let tail = between(next, 300, 800);
    const reports: Array<{ firstChanged: number; dropped: number; messages: number }> = [];
    for (let turn = 0; turn < TURNS; turn += 1) {
      const applied = applyShape(next, "leak", history, []);
      const cacheRead = prefix;
      const cacheWrite = tail;
      const warned = observeTurn({ session: "s", messages: applied.messages, cacheRead, cacheWrite });
      if (warned) {
        reports.push(warned);
        assert.deepEqual(
          { firstChanged: warned.firstChanged, dropped: warned.dropped, messages: warned.messages },
          { firstChanged: applied.firstChanged, dropped: applied.dropped, messages: applied.messages.length },
          `seed ${seed}, turn ${turn}: the report does not name the real rewrite`,
        );
        assert.equal(warned.cacheRead, cacheRead);
        assert.equal(warned.cacheWrite, cacheWrite);
      }
      tail += between(next, 50, 300);
      history = applied.messages;
    }
    assert.equal(reports.length, 1, `seed ${seed}: ${reports.length} warnings for one episode`);
  }
});

test("a rewrite below the cache floor never warns, because no cache was broken", () => {
  // The previous total is what the last turn read plus wrote, so a small total
  // has to stay small every turn: a single 1200-token write is already cache
  // worth reporting a miss against.
  for (const write of [0, 1, 300, 1023]) {
    for (let seed = 1; seed <= SCENARIOS; seed += 1) {
      resetHistoryWatch();
      const next = random(seed);
      let history: Message[] = [...base(), reply("r0"), text("u0")];
      for (let turn = 0; turn < TURNS; turn += 1) {
        const applied = applyShape(next, "leak", history, []);
        const warned = observeTurn({ session: "s", messages: applied.messages, cacheRead: 0, cacheWrite: write });
        assert.equal(
          warned,
          undefined,
          `seed ${seed}, turn ${turn}: warned after caching only ${write} tokens per turn`,
        );
        history = applied.messages;
      }
    }
  }
});

test("a healthy stretch re-arms the warning for a later episode", () => {
  // Three leaks, a long healthy stretch, three leaks. Each episode has two
  // consecutive divergent turns, so each is reported exactly once, on its
  // second turn, and the recovery must re-arm the warning for the second.
  const phases: Shape[] = [
    "leak",
    "leak",
    "leak",
    ...Array<Shape>(12).fill("append"),
    "leak",
    "leak",
    "leak",
  ];
  // The first turn of a session only establishes a baseline, so the three leaks
  // at turns 0-2 report on turn 2; the three at turns 15-17 report on turn 16,
  // after the twelve healthy turns in between have re-armed the warning.
  const expectedTurns = [2, 16];
  for (let seed = 1; seed <= SCENARIOS; seed += 1) {
    resetHistoryWatch();
    const next = random(seed);
    let history: Message[] = [...base(), reply("r0"), text("u0")];
    const prefix = between(next, 4000, 10_000);
    let tail = between(next, 300, 800);
    const warningTurns: number[] = [];
    phases.forEach((shape, turn) => {
      const applied = applyShape(next, shape, history, []);
      const leaking = shape === "leak";
      // A healthy turn reuses the whole prefix plus its tail. A leaking one
      // reuses only the prefix and rewrites the tail, so the miss is the tail's
      // size while the read stays the larger number.
      const cacheRead = leaking ? prefix : prefix + tail;
      const cacheWrite = tail;
      if (observeTurn({ session: "s", messages: applied.messages, cacheRead, cacheWrite })) warningTurns.push(turn);
      tail += between(next, 50, 300);
      history = applied.messages;
    });
    assert.deepEqual(warningTurns, expectedTurns, `seed ${seed}: warnings on the wrong turns`);
  }
});

test("tracking many sessions stays bounded", () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    resetHistoryWatch();
    const next = random(seed);
    const count = between(next, 65, 400);
    for (let session = 0; session < count; session += 1) {
      observeTurn({ session: `s${session}`, messages: [...base(), text(`u${session}`)], ...cachePair(next) });
    }
    assert.ok(trackedSessionCount() <= 64, `seed ${seed}: tracked ${trackedSessionCount()} sessions`);
  }
});
