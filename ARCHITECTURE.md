# Architecture

This document explains how pi-claude-code works internally. For installation
and usage, see [README.md](README.md).

## Overview

The extension registers a Pi provider that routes all Claude model
communication through the official Claude Code CLI. It talks to Claude Code
through Claude Code's native `stream-json` protocol and translates streamed
responses back into Pi's message format.

Pi remains responsible for conversation history, approvals, compaction, and tool
execution. The extension exposes Pi's tools to Claude Code through an inert MCP
inventory. Claude can request a tool, but Claude Code cannot execute it; the
request is returned to Pi instead.

## Authentication

Claude Code owns and stores its credentials. The extension does not read its
credential files, refresh its tokens, or persist them. Authenticated request
headers do pass transiently through the local turn relay described below.

The provider has an ambient API-key-style auth method without a login flow. Its
`check()` runs `claude auth status` and reports the provider as configured only
when Claude Code is installed and logged in, so Pi hides the models otherwise.
Requests resolve to a placeholder key. It reports Claude
subscription logins as OAuth-shaped auth so that Pi labels list-price accounting
as a subscription. The provider also declares an `oauth` method, marked
`isSubscription`, only so Pi's subscription-aware UI works. Its `login()` never
starts a flow; it tells the user to run `claude auth login`.

Claude Code child processes do not inherit `ANTHROPIC_API_KEY`. The parent
environment is unchanged. Inherited auth-token, proxy, Bedrock, Vertex, and
Foundry overrides are still rejected to avoid silently changing authentication
or billing.

## Usage-credit guard

Claude Code emits a `rate_limit_event` for each turn. If it reports
`isUsingOverage`, the response was charged to usage credits rather than plan
limits, and the turn fails with a non-retryable `Claude Code billing` error
unless `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` is set. Upstream rejections that
ask for usage credits (for example third-party app classification) are
rewritten into the same kind of error. The latest rate-limit status is attached
to the assistant message as a `claude-code.rate-limit` diagnostic.

## Process reuse

Linear conversations may reuse a warm Claude Code process. Only exact linear
continuations reuse one. Branches, edits, configuration changes, errors, and
tool-use boundaries fall back to a fresh process, which replays Pi's full
conversation. At most two processes are retained, and no process is retained
for more than five minutes.

## Local turn relay

Each Claude Code worker receives an `ANTHROPIC_BASE_URL` that points to a
random, loopback-only HTTP route owned by this extension.

The relay exists because Pi, rather than Claude Code, owns the agent loop and
tool execution. In particular, it:

- forwards exactly one Anthropic Messages request for each Pi turn and rejects
  additional native recovery attempts. Claude Code can otherwise issue another
  generation after an inert MCP tool call, even with one turn and HTTP retries
  disabled;
- captures and streams the first upstream response before Claude Code processes
  it, preserving signed thinking, tool arguments, usage, and the native stop
  reason. This lets Pi retain a valid tool request even when Claude Code later
  reports an `error_max_turns` boundary or a synthetic recovery error;
- rebuilds every user message from Pi's own history. Claude Code adds
  reminders to user messages and tool results (auto-memory, CLAUDE.md, the
  account email, attachments). The relay matches Pi's blocks to Claude Code's
  in order and drops the rest. It keeps Claude Code's copies of images, because
  it may have downscaled them and added a note on how to map coordinates back
  to the original. Workers also disable auto-memory and CLAUDE.md loading, so
  those reminders are not created in the first place. If a request no longer
  lines up with Pi's history, the turn fails rather than sending a guess;
- relies on replayed assistant frames carrying the model that answered
  (`responseModel`, recorded from `message_start`, else Pi's stored
  `message.model`). Claude Code drops signed thinking from replayed turns it
  cannot attribute to the running model (no tag, `default`, or another
  model), so without the tag every step re-reasons from scratch. Because the
  tag passes that filter, `prepareMessages` is the only guard against
  replaying another model's signatures. Symptom if a future Claude Code
  changes this: requests carry no thinking in their history and runs take
  more, smaller steps;
- records Claude Code's initial native system messages (environment, date),
  then restores their stable layout during full-history replay. When the date
  changes during a session, it moves the newest date reminder to the end of the
  request and drops older ones, so warm and fresh turns share a prefix. It also
  adjusts cache breakpoints so tool rounds do not continually invalidate the
  prompt-cache prefix, and keeps the final breakpoint off trailing system
  messages;
- injects supported mid-conversation tool additions and removals at their
  original assistant boundaries and adds the corresponding Anthropic beta
  header; and
- ties cancellation to the active upstream socket as well as the Claude Code
  process.

## Request trace

Setting `PI_CLAUDE_CODE_TRACE_DIR` makes each turn append one JSON line to an
owner-only file in that directory. A line holds the request as Claude Code sent
it and as the relay forwarded it — model, top-level keys, system blocks and
length, tool count, one digest per message, cumulative prefix digests, and the
position and TTL of every `cache_control` marker — plus response status, request
id, token usage, and the relay outcome. Message text, tool arguments, file
contents and credentials never reach the file, and a failure is stored as a kind
plus a digest rather than as text, because a failure message can quote an
upstream error body or the tail of Claude Code's stderr. The relay's own failure
is kept the same way for the same reason.

Digests are HMACs under a random key created beside the traces (`trace.key`,
owner-only). An unkeyed digest of a short message can be confirmed offline by
hashing guesses, so the key keeps a shared trace from proving what a message
said. Digests stay comparable within one directory, which is all the diagnosis
needs; sharing the key along with the traces restores that correlation.

Prefix digests are chained rather than recomputed per position, so the cost is
linear in the history instead of quadratic on the request path. Each turn is
queued for writing and a session's cleanup flushes the queue, so the last turn —
often the failing one — is not lost at exit. `npm run trace:report -- <dir>`
reads a directory back and prints, per session, how much of the prompt the cache
served, which turn first changed history instead of appending to it, where cache
breakpoints and the tool set moved, and which turns failed. A line that parses as
JSON but is not a recorded turn is counted as unreadable rather than aborting the
report, since a trace file can be truncated mid-write.

## Cache-rewrite warning

Pi's history is append-only in normal use, so each turn should begin with every
message of the previous turn. The extension compares consecutive turns of a
session and reports a `claude-code.cache-rewrite` diagnostic when the history
was rewritten instead: the messages no longer match from some position that is
not the start of the conversation, and this turn read back less of the cache
than the previous turn had cached. The miss test matters — a rewrite in the
middle of a long history still hits the prefix before it, so a turn reads a lot
and writes little; comparing reads against writes would only catch a cold cache,
which is what a five-minute expiry looks like. An append, a shortened history
that is still a prefix (abort, branch, revert) and a wholesale replacement
(compaction) never qualify, and the warning waits for two consecutive such turns,
so a single branch or edit does not trigger it. It is emitted once per session
and re-arms after ten appended turns, so a later episode is reported too.

Comparing costs something, because it runs on every turn before the reply
returns: re-serializing a thousand messages took about 160 ms per turn and two
thousand about 240 ms, which is real latency for a diagnostic that usually stays
silent. Digests are therefore memoized per message object, so each message is
serialized once and a later turn pays only for the messages it added — 0.37 ms
per turn on a two-thousand-turn replay instead of 31 ms. Pi replaces a message it
edits with a new object, which is digested afresh; a content change made in place
on an object seen before would be missed, and the growth rule below already
excludes in-place edits from the warning.

Messages are compared by what they contribute to the request. Fields Pi may
update on a stored message without changing the prompt — `timestamp`, `usage`,
`cost`, `diagnostics`, `responseId`, `durationMs`, and the message's
`provider`/`api`/`model` identity — are ignored, and the comparison is
order-independent, so an annotation or a cost recomputation is not a rewrite.
Those names are ignored only at the top level of a message: a tool argument
called `model` or `timestamp` is content, and dropping it would hide a change.
The comparison also requires the history to have grown: an edit replaces the
last message and resends the same count, while a leaked message is followed by
the reply and the next prompt. Rewrites the extension itself makes on the wire
(the date reminder, media pruning, replay) are invisible here because the
warning observes Pi's messages, not the rendered request.

The diagnostic's `details` carry the first changed message index, the message
count, how many messages were dropped, and the cache read/write totals, plus a
`summary` sentence. This is what an extension that injects a message into each
request without persisting it looks like from the worker's side: the message
reaches the request every turn and history never keeps it, so the prompt cache
cannot be reused from that point.

The thresholds are heuristics, so generated tests check the guarantees that must
hold for any cache numbers rather than one scenario each: an append, an edit, a
branch or revert, a compaction, or a bookkeeping-only update never warns; a turn
that reads back what the previous turn cached never warns; a warm-prefix rewrite
is reported once, naming the true first changed index and the real number of
dropped messages; nothing warns below the cache floor; and a healthy stretch
re-arms a later episode. Mutation evidence: restoring the reads-against-writes
gate, raising the tolerance until it never misses, and dropping the bookkeeping
fields each fail a different one of those.

The miss threshold was also checked against real traffic rather than reasoned
about. Replaying every recorded Claude Code turn on one machine — 2,687 of the
2,722 in 48 sessions, the remainder beyond a per-session cap — through the
warning produced no warning, while the miss test on its own was satisfied on 544
of the 2,613 warm turns (21%). So what keeps the warning quiet on real traffic is
the divergence test, not the tolerance: a 256-token tolerance is loose enough
that cache expiry alone trips it on one turn in five, and it is the requirement
that the history also failed to extend that makes the combination rare. That
replay followed one branch per session, so it cannot exhibit a rewrite at all;
the divergence side on real data is still unobserved, and
`npm run trace:report` is the instrument for it. The report replays this warning's own rule and thresholds over a recorded
trace and names the turns it would have reported — a prediction rather than the
warning's own output, because a trace holds the bodies that reached the wire
while the warning compares Pi's messages with bookkeeping fields stripped. Only
successful turns feed that replay, because only they reach the warning: a failed
turn never updates the state it observes, so counting one would name a turn the
warning could not have reported.

## Tool schemas

Tool schemas are normalized for Claude Code. Nullable variants and schema
composition such as `oneOf`, `allOf`, and `anyOf` may be simplified or removed.

Tool names outside `[A-Za-z0-9_-]{1,50}` get a stable alias in Claude Code's
inventory and history. Pi receives calls under the original tool name.

Exact mid-conversation tool additions and removals, including prompt-cache
preservation, work only on supported models. Other cases fall back to the
current tool state and may lose prompt-cache reuse.
