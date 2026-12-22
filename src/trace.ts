/**
 * Opt-in request trace for prompt-cache and replay debugging.
 *
 * `PI_CLAUDE_CODE_TRACE_DIR` makes every turn append one JSON line describing
 * the request as Claude Code sent it (`request`) and as the relay forwarded it
 * (`forwarded`). Only digests, counts, block types and cache_control positions
 * are recorded: message text, tool arguments and credentials never reach the
 * file. Digests are keyed by a random file beside the traces, so a shared trace
 * does not let a recipient confirm guessed content, and a failure is kept as a
 * kind plus a digest because its text can quote an upstream error body.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NativeUsage } from "./native-types.ts";

export const TRACE_DIR_ENV = "PI_CLAUDE_CODE_TRACE_DIR";

const DIGEST_HEX = 16;
/** Random key written beside the traces, so a digest cannot be matched against guessed text. */
const KEY_FILE = "trace.key";
const KEY_BYTES = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Short stable digest of a value, used where the value itself must not be
 * stored. With a key, this is an HMAC: without one, a recipient could confirm
 * a guessed message, credential or file path by hashing candidates. Digests
 * remain comparable within one trace directory, which is all the diagnosis
 * needs.
 */
export function digest(value: unknown, key?: Buffer | string): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  const hash = key ? createHmac("sha256", key).update(text) : createHash("sha256").update(text);
  return hash.digest("hex").slice(0, DIGEST_HEX);
}

function parseBody(body: Buffer | string | undefined | null): Record<string, unknown> | undefined {
  if (!body) return undefined;
  const text = typeof body === "string" ? body : body.toString("utf8");
  try {
    const payload: unknown = JSON.parse(text);
    return isRecord(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}

function cacheMarker(value: unknown): string {
  const ttl = isRecord(value) ? value.ttl : undefined;
  return typeof ttl === "string" && ttl ? `:${ttl}` : ":ephemeral";
}

export interface RequestShape {
  model?: string;
  digest: string;
  keys: string[];
  system: { blocks: number; length: number; digest: string };
  tools: { count: number; digest: string };
  messages: Array<{ role: string; digest: string }>;
  /** Digest of `messages[0..i]`, so consecutive turns show the first changed index. */
  prefixes: string[];
  /** `cache_control` positions, e.g. `tools[7]:bash`, `messages[12].0:text:1h`. */
  cacheBreakpoints: string[];
}

/** Summarize a Messages request body without keeping any of its content. */
export function describeRequest(
  body: Buffer | string | undefined | null,
  key?: Buffer | string,
): RequestShape | undefined {
  const payload = parseBody(body);
  if (!payload) return undefined;

  const system = Array.isArray(payload.system) ? payload.system : [];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const breakpoints: string[] = [];

  system.forEach((block, index) => {
    if (isRecord(block) && block.cache_control) breakpoints.push(`system[${index}]${cacheMarker(block.cache_control)}`);
  });
  tools.forEach((tool, index) => {
    if (!isRecord(tool) || !tool.cache_control) return;
    const name = typeof tool.name === "string" ? `:${tool.name}` : "";
    breakpoints.push(`tools[${index}]${name}${cacheMarker(tool.cache_control)}`);
  });

  // Prefix digests are chained rather than re-hashing every head of the list:
  // a long history made that quadratic, twice per turn on the request path.
  const prefixes: string[] = [];
  let chain = "";
  const shape = messages.map((message, index) => {
    const role = isRecord(message) && typeof message.role === "string" ? message.role : "unknown";
    if (isRecord(message) && Array.isArray(message.content)) {
      message.content.forEach((block, blockIndex) => {
        if (!isRecord(block) || !block.cache_control) return;
        const type = typeof block.type === "string" ? block.type : "block";
        breakpoints.push(`messages[${index}].${blockIndex}:${type}${cacheMarker(block.cache_control)}`);
      });
    }
    const messageDigest = digest(message, key);
    chain = digest(`${chain}:${messageDigest}`, key);
    prefixes.push(chain);
    return { role, digest: messageDigest };
  });

  const model = typeof payload.model === "string" ? payload.model : undefined;
  return {
    ...(model ? { model } : {}),
    digest: digest(payload, key),
    keys: Object.keys(payload).sort(),
    system: {
      blocks: system.length,
      length: (JSON.stringify(payload.system ?? null) ?? "").length,
      digest: digest(payload.system ?? null, key),
    },
    tools: { count: tools.length, digest: digest(tools, key) },
    messages: shape,
    prefixes,
    cacheBreakpoints: breakpoints,
  };
}

export interface UsageTrace {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** Keep the usage numbers that explain a cache hit or miss, without the rest of the message. */
export function usageSummary(usage: NativeUsage | undefined): UsageTrace | undefined {
  if (!usage) return undefined;
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    reasoning: count(details.thinking_tokens),
  };
}

/**
 * A failure without its text: messages can quote an upstream error body or the
 * tail of Claude Code's stderr, which is content the trace must not keep.
 */
export interface TraceError {
  kind: string;
  digest: string;
  length: number;
}

export interface TurnTrace {
  at: string;
  sessionId?: string;
  continuation: boolean;
  durationMs: number;
  outcome: "ok" | "error";
  error?: TraceError;
  request?: RequestShape;
  forwarded?: RequestShape;
  response: {
    status?: number;
    requestId?: string;
    errorType?: string;
    complete: boolean;
    usage?: UsageTrace;
  };
  relay: {
    denials: number;
    upstreamFailed: boolean;
    /** A relay failure, kept as a kind and a digest: its text can quote a body. */
    failure?: TraceError;
  };
}

/**
 * Appends one JSON line per turn. Writes are queued so a slow disk never holds
 * up a reply, and every failure is swallowed: tracing is diagnostic only.
 */
export class RequestTrace {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  readonly file: string;
  private readonly key: Buffer;

  private constructor(file: string, key: Buffer) {
    this.file = file;
    this.key = key;
  }

  static async open(directory: string, now = new Date(), pid = process.pid): Promise<RequestTrace> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stamp = now.toISOString().replace(/[:.]/gu, "-");
    const trace = new RequestTrace(join(directory, `trace-${stamp}-${pid}.jsonl`), await traceKey(directory));
    // Create the file owner-only before the first record is appended.
    await appendFile(trace.file, "", { mode: 0o600, flag: "a" });
    return trace;
  }

  /** Summarize a request body with this trace's key, keeping none of its content. */
  describe(body: Buffer | string | undefined | null): RequestShape | undefined {
    return describeRequest(body, this.key);
  }

  /** Reduce a failure to its kind and a digest, never its text. */
  describeError(message: string): TraceError {
    return { kind: errorKind(message), digest: digest(message, this.key), length: message.length };
  }

  record(entry: TurnTrace): void {
    if (this.stopped) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue.then(
      () => appendFile(this.file, line, { mode: 0o600, flag: "a" }).then(() => undefined),
      () => undefined,
    ).catch(() => {
      this.stopped = true;
    });
    open.add(this);
  }

  async flush(): Promise<void> {
    await this.queue;
  }
}

/** Classify a failure so a trace stays useful without quoting its text. */
function errorKind(message: string): string {
  if (/^Claude quota exceeded/u.test(message)) return "quota";
  if (/billing:/u.test(message)) return "billing";
  if (/upstream said/u.test(message)) return "upstream";
  if (/Incomplete Claude Code response/u.test(message)) return "incomplete";
  if (/API error/u.test(message)) return "api";
  if (/timed? ?out|timeout/iu.test(message)) return "timeout";
  if (/abort/iu.test(message)) return "aborted";
  return "other";
}

/**
 * Read this directory's digest key, or create it. Several workers can share a
 * directory, so creation races are resolved by re-reading the winner.
 */
async function traceKey(directory: string): Promise<Buffer> {
  const file = join(directory, KEY_FILE);
  const existing = await readFile(file, "utf8").catch(() => undefined);
  if (existing && /^[0-9a-f]{64}$/u.test(existing.trim())) return Buffer.from(existing.trim(), "hex");
  const created = randomBytes(KEY_BYTES);
  await writeFile(file, created.toString("hex"), { mode: 0o600, flag: "wx" }).catch(() => undefined);
  const written = await readFile(file, "utf8").catch(() => undefined);
  return written && /^[0-9a-f]{64}$/u.test(written.trim()) ? Buffer.from(written.trim(), "hex") : created;
}

/** Traces written in this process, so their queued lines can be flushed on shutdown. */
const open = new Set<RequestTrace>();

/** Finish queued trace writes; the last turn is often the failing one. */
export async function flushTraces(): Promise<void> {
  await Promise.allSettled([...open].map((trace) => trace.flush()));
}

/** Traces registered for shutdown flushing. Tests only. */
export function registeredTraceCount(): number {
  return open.size;
}

const traces = new Map<string, Promise<RequestTrace | undefined>>();

/** The process-wide trace for a configured directory, or undefined when tracing is off. */
export function requestTrace(env: Record<string, string | undefined>): Promise<RequestTrace | undefined> {
  const directory = env[TRACE_DIR_ENV]?.trim();
  if (!directory) return Promise.resolve(undefined);
  const existing = traces.get(directory);
  if (existing) return existing;
  const created = RequestTrace.open(directory).catch(() => undefined);
  traces.set(directory, created);
  // A failed open must not stay cached as "tracing is off" for the process.
  void created.then((trace) => {
    if (!trace && traces.get(directory) === created) traces.delete(directory);
  });
  return created;
}
