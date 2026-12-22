import assert from "node:assert/strict";
import test from "node:test";
import {
  describeHistoryRewrite,
  observeTurn,
  resetHistoryWatch,
  trackedSessionCount,
} from "../src/cache-watch.ts";

const system = { role: "system", content: "system", timestamp: 0 };
const user = (text: string, timestamp = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp });
const assistant = (text: string, timestamp = 2) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp,
});
const injected = { role: "user", content: [{ type: "text", text: "injected" }], timestamp: 99 };

/** A turn whose prompt cache was written from scratch. */
const rebuilt = { cacheRead: 0, cacheWrite: 4000 };
/** A turn served mostly from cache. */
const cached = { cacheRead: 4000, cacheWrite: 200 };

test.beforeEach(() => resetHistoryWatch());

test("an appended history is not a rewrite", () => {
  observeTurn({ session: "s", messages: [system, user("a")], ...rebuilt });
  const second = observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b")], ...rebuilt });
  assert.equal(second, undefined);
});

test("the same divergence on two turns warns once and names the numbers", () => {
  assert.equal(observeTurn({ session: "s", messages: [system, user("a"), injected], ...rebuilt }), undefined);
  // The first divergent turn only counts; the warning waits for a second one.
  assert.equal(
    observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b"), injected], ...rebuilt }),
    undefined,
  );
  const warned = observeTurn({
    session: "s",
    messages: [system, user("a"), assistant("ok"), user("b"), assistant("ok2"), user("c"), injected],
    ...rebuilt,
  });
  assert.deepEqual(warned, { firstChanged: 4, messages: 7, dropped: 1, cacheRead: 0, cacheWrite: 4000 });
  const fourth = observeTurn({
    session: "s",
    messages: [
      system,
      user("a"),
      assistant("ok"),
      user("b"),
      assistant("ok2"),
      user("c"),
      assistant("ok3"),
      user("d"),
      injected,
    ],
    ...rebuilt,
  });
  assert.equal(fourth, undefined, "the warning is emitted once per session");
});

test("a rewrite in the middle of a warm history warns", () => {
  // The messages before the injection still hit the cache, so the turn reads a
  // lot and writes little. Gating on write > read would miss this entirely.
  const history = (turn: number) => {
    const messages: unknown[] = [system, user("a"), assistant("ok"), user("b"), assistant("ok2"), user("c")];
    for (let index = 0; index < turn; index += 1) messages.push(assistant("r" + index), user("p" + index));
    return messages
      .slice(0, 2)
      .concat([{ role: "user", content: [{ type: "text", text: "injected " + turn }], timestamp: 1 }], messages.slice(2));
  };
  const warm = { cacheRead: 3000, cacheWrite: 27000 };
  assert.equal(observeTurn({ session: "s", messages: history(0), cacheRead: 0, cacheWrite: 4000 }), undefined);
  assert.equal(observeTurn({ session: "s", messages: history(1), ...warm }), undefined);
  const warned = observeTurn({ session: "s", messages: history(2), ...warm });
  assert.ok(warned, "a mid-history rewrite must warn even with a warm prefix");
  assert.equal(warned.firstChanged, 2);
  assert.ok(warned.dropped > 1, "the messages after the rewrite no longer match either");
});

test("a single divergence that recovers does not warn", () => {
  observeTurn({ session: "s", messages: [system, user("a"), injected], ...rebuilt });
  observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b")], ...rebuilt });
  const recovered = observeTurn(
    { session: "s", messages: [system, user("a"), assistant("ok"), user("b"), assistant("ok2"), user("c")], ...rebuilt },
  );
  assert.equal(recovered, undefined);
});

test("a divergent turn that was served from cache does not count", () => {
  observeTurn({ session: "s", messages: [system, user("a"), injected], ...cached });
  observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b"), injected], ...cached });
  const third = observeTurn(
    { session: "s", messages: [system, user("a"), assistant("ok"), user("b"), assistant("ok2"), user("c"), injected], ...rebuilt },
  );
  assert.equal(third, undefined);
});

test("a rewrite near the start of a long history is not dismissed as an edit", () => {
  const long = (turn: number) => {
    const messages: unknown[] = [system];
    for (let index = 0; index < 40 + turn; index += 1) messages.push(user("u" + index), assistant("a" + index));
    return messages
      .slice(0, 1)
      .concat([{ role: "user", content: [{ type: "text", text: "injected " + turn }], timestamp: 1 }], messages.slice(1));
  };
  const warm = { cacheRead: 3000, cacheWrite: 27000 };
  assert.equal(observeTurn({ session: "s", messages: long(0), cacheRead: 0, cacheWrite: 4000 }), undefined);
  observeTurn({ session: "s", messages: long(1), ...warm });
  const warned = observeTurn({ session: "s", messages: long(2), ...warm });
  assert.ok(warned);
  assert.equal(warned.firstChanged, 1);
  assert.ok(warned.dropped > 40, "everything after the rewrite counts as no longer matching");
});

test("a wholesale rewrite such as compaction is not a leak", () => {
  observeTurn({ session: "s", messages: [system, user("a"), user("b"), assistant("ok"), user("c")], ...rebuilt });
  observeTurn({ session: "s", messages: [system, user("summary"), assistant("resumed")], ...rebuilt });
  const third = observeTurn({ session: "s", messages: [system, user("summary"), assistant("resumed"), user("next")], ...rebuilt });
  assert.equal(third, undefined);
});

test("a shrunken history such as an aborted turn is not a rewrite", () => {
  observeTurn({ session: "s", messages: [system, user("a"), assistant("gone"), user("b")], ...rebuilt });
  const second = observeTurn({ session: "s", messages: [system, user("a"), assistant("ok")], ...rebuilt });
  assert.equal(second, undefined);
});

test("turns without a session id are never compared", () => {
  observeTurn({ messages: [system, user("a"), injected], ...rebuilt });
  const second = observeTurn({ messages: [system, user("a"), assistant("ok"), user("b"), injected], ...rebuilt });
  assert.equal(second, undefined);
});

test("the warning names the numbers it observed", () => {
  const text = describeHistoryRewrite({ firstChanged: 2, messages: 5, dropped: 1, cacheRead: 120, cacheWrite: 4000 });
  assert.match(text, /from message 2 of 5, 1 message\(s\) no longer match/u);
  assert.match(text, /wrote 4000 cache tokens and read back only 120/u);
  assert.match(text, /PI_CLAUDE_CODE_TRACE_DIR/u);
  // The cause is offered as an example, not an accusation.
  assert.match(text, /for example when an extension injects it per request/u);
});

test("tracks at most 64 sessions", () => {
  const injectedTurn = (index: number) => [system, user(`a${index}`), injected];
  for (let index = 0; index < 200; index += 1) {
    observeTurn({ session: `s${index}`, messages: injectedTurn(index), ...rebuilt });
  }
  assert.equal(trackedSessionCount(), 64);
});

test("an evicted session starts over instead of warning immediately", () => {
  const injectedTurn = (index: number) => [system, user(`a${index}`), injected];
  // One divergent state for s0, then enough other sessions to evict it.
  observeTurn({ session: "s0", messages: [system, user("a0"), injected], ...rebuilt });
  for (let index = 0; index < 200; index += 1) {
    observeTurn({ session: `s${index}`, messages: injectedTurn(index), ...rebuilt });
  }
  assert.equal(trackedSessionCount(), 64);

  // A leaked message keeps the history growing by a turn, which is what a
  // remembered session would warn about on its second divergent turn.
  const divergent = (step: number) => {
    const messages = [system, user("a0")];
    for (let index = 0; index < step; index += 1) messages.push(assistant("ok" + index), user("b" + index));
    return messages.concat([injected]);
  };
  assert.equal(observeTurn({ session: "s0", messages: divergent(1), ...rebuilt }), undefined);
  assert.equal(
    observeTurn({ session: "s0", messages: divergent(2), ...rebuilt }),
    undefined,
    "a forgotten session cannot count a divergence from its old history",
  );
  assert.ok(
    observeTurn({ session: "s0", messages: divergent(3), ...rebuilt }),
    "but it warns on its second divergence from its new history",
  );
});

test("a later episode warns again after a healthy stretch", () => {
  const divergent = (step: number) => {
    const messages = [system, user("a")];
    for (let index = 0; index < step; index += 1) messages.push(assistant("ok" + index), user("b" + index));
    return messages.concat([injected]);
  };
  observeTurn({ session: "s", messages: divergent(1), ...rebuilt });
  observeTurn({ session: "s", messages: divergent(2), ...rebuilt });
  assert.ok(observeTurn({ session: "s", messages: divergent(3), ...rebuilt }), "first episode warns");

  // Ten appended turns are a healthy stretch, so the next leak is a new episode.
  let appended = divergent(3);
  for (let index = 0; index < 10; index += 1) {
    appended = appended.concat([assistant("ok" + index + "x"), user("c" + index)]);
    observeTurn({ session: "s", messages: appended, cacheRead: 30000, cacheWrite: 500 });
  }

  // The new leak sits in the middle, with content that changes every turn.
  const episode = (turn: number) => {
    const grown = appended.concat(
      Array.from({ length: turn }, (_, index) => [assistant("z" + index), user("q" + index)]).flat(),
    );
    return grown
      .slice(0, 2)
      .concat([{ role: "user", content: [{ type: "text", text: "later reminder " + turn }], timestamp: 1 }], grown.slice(2));
  };
  const warm = { cacheRead: 3000, cacheWrite: 27000 };
  assert.equal(observeTurn({ session: "s", messages: episode(1), ...warm }), undefined);
  assert.ok(observeTurn({ session: "s", messages: episode(2), ...warm }), "a second leak episode is reported too");
});


test("a bookkeeping update on a stored message is not a rewrite", () => {
  const assistantWith = (usage: number, cost?: number) => ({
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    timestamp: 2,
    usage: { input: usage },
    ...(cost === undefined ? {} : { cost }),
  });
  observeTurn({ session: "s", messages: [system, user("a"), assistantWith(10), user("b")], ...rebuilt });
  const second = observeTurn({
    session: "s",
    messages: [
      system,
      user("a"),
      { ...assistantWith(99, 0.4), diagnostics: [{ type: "claude-code.turn-relay", timestamp: 5 }] },
      user("b"),
      assistant("ok2"),
      user("c"),
    ],
    ...rebuilt,
  });
  assert.equal(second, undefined, "usage, cost and diagnostics do not reach the request");
});

test("bookkeeping mutated in place on the same object is not a rewrite", () => {
  // Digests are memoized per message object, so a long history is not
  // re-serialized every turn. Pi updates stored messages in place when it
  // recomputes usage or cost; that must not read as a difference, and the memo
  // must not freeze the digest of a stripped field either.
  const stored = { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 2, usage: { input: 10 } };
  observeTurn({ session: "s", messages: [system, user("a"), stored, user("b")], ...rebuilt });
  stored.usage.input = 99;
  stored.timestamp = 7;
  const second = observeTurn({
    session: "s",
    messages: [system, user("a"), stored, user("b"), assistant("ok2"), user("c")],
    ...rebuilt,
  });
  assert.equal(second, undefined, "the same object with new bookkeeping is still the same message");
});

test("message key order does not decide the comparison", () => {
  observeTurn({ session: "s", messages: [system, { role: "user", content: [{ type: "text", text: "a" }] }], ...rebuilt });
  const second = observeTurn({
    session: "s",
    messages: [
      system,
      { content: [{ text: "a", type: "text" }], role: "user" },
      assistant("ok"),
      user("b"),
    ],
    ...rebuilt,
  });
  assert.equal(second, undefined);
});

test("editing the last message twice does not warn", () => {
  // An edit replaces the final message and re-sends the same count, so Pi's
  // history is not growing the way a leaked message makes it grow.
  observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("draft")], ...rebuilt });
  const edited = observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("draft v2")], ...rebuilt });
  const reedited = observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("draft v3")], ...rebuilt });
  assert.equal(edited, undefined);
  assert.equal(reedited, undefined);
});

test("an aborted turn followed by a new prompt is not a rewrite", () => {
  observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b")], ...rebuilt });
  // The aborted assistant reply never enters history, so the next prompt
  // appends instead of diverging.
  observeTurn({ session: "s", messages: [system, user("a"), assistant("ok"), user("b"), user("c")], ...rebuilt });
  const third = observeTurn({
    session: "s",
    messages: [system, user("a"), assistant("ok"), user("b"), assistant("ok2"), user("c"), assistant("ok3"), user("d")],
    ...rebuilt,
  });
  assert.equal(third, undefined);
});

test("a tool turn whose result was filled in stays append-only", () => {
  const call = { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash" }], timestamp: 3 };
  const filled = {
    role: "toolResult",
    toolCallId: "t1",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "No result provided" }],
  };
  observeTurn({ session: "s", messages: [system, user("a"), call, filled], ...rebuilt });
  const second = observeTurn({ session: "s", messages: [system, user("a"), call, filled, assistant("ok"), user("b")], ...rebuilt });
  assert.equal(second, undefined);
});

test("an explicitly undefined field is not a content change", () => {
  // Pi normalizes an omitted optional field to `undefined` in some paths. It
  // contributes nothing to the request, so it must contribute nothing here
  // either: hashing it as `null` would make the shared message differ and every
  // following turn read as a rewritten history.
  const plain = { role: "user", content: [{ type: "text", text: "a" }], timestamp: 1 };
  const explicit = { role: "user", content: [{ type: "text", text: "a", cache_control: undefined }], timestamp: 1 };
  assert.equal(observeTurn({ session: "s", messages: [system, plain], ...rebuilt }), undefined);
  // The two forms alternate, which is what Pi does when one path normalizes the
  // field and another leaves it out.
  const second = observeTurn({ session: "s", messages: [system, explicit, assistant("ok")], ...rebuilt });
  assert.equal(second, undefined, "the swap must still read as an append");
  const third = observeTurn({
    session: "s",
    messages: [system, plain, assistant("ok"), assistant("ok2"), user("c")],
    ...rebuilt,
  });
  assert.equal(third, undefined, "and must not accumulate a divergence across turns");
});
