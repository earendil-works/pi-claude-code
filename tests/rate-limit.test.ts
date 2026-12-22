import assert from "node:assert/strict";
import test from "node:test";
import { forwardRateLimit, rateLimitResponse } from "../src/rate-limit.ts";

test("maps Claude Code rate-limit events onto unified Anthropic headers", () => {
  const response = rateLimitResponse({
    status: "allowed",
    resetsAt: 1789770600,
    rateLimitType: "five_hour",
    unifiedWindows: {
      five_hour: { utilization: 0.14, resetsAt: 1789770600 },
      seven_day: { utilization: 0.01, resetsAt: 1790042400 },
      seven_day_overage_included: { utilization: 0.5, resetsAt: 1790042400 },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-reset": "1789770600",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-utilization": "0.14",
    "anthropic-ratelimit-unified-5h-reset": "1789770600",
    "anthropic-ratelimit-unified-7d-utilization": "0.01",
    "anthropic-ratelimit-unified-7d-reset": "1790042400",
    "anthropic-ratelimit-unified-7d_oi-utilization": "0.5",
    "anthropic-ratelimit-unified-7d_oi-reset": "1790042400",
  });
});

test("fills the event's own window when unifiedWindows is absent", () => {
  const response = rateLimitResponse({
    status: "allowed_warning",
    resetsAt: 1789770600,
    rateLimitType: "five_hour",
    utilization: 0.92,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers["anthropic-ratelimit-unified-5h-utilization"], "0.92");
  assert.equal(response.headers["anthropic-ratelimit-unified-5h-reset"], "1789770600");
});

test("prefers unifiedWindows over the event's own window", () => {
  const response = rateLimitResponse({
    status: "allowed",
    resetsAt: 1789000000,
    rateLimitType: "five_hour",
    utilization: 0.9,
    unifiedWindows: { five_hour: { utilization: 0.14, resetsAt: 1789770600 } },
  });
  assert.equal(response.headers["anthropic-ratelimit-unified-5h-utilization"], "0.14");
  assert.equal(response.headers["anthropic-ratelimit-unified-5h-reset"], "1789770600");
});

test("reports overage, rejected status, and unknown windows without inventing claims", () => {
  const overage = rateLimitResponse({
    status: "allowed_warning",
    resetsAt: 1789000000,
    rateLimitType: "overage",
    utilization: 0.8,
    overageResetsAt: 1790812800,
  });
  assert.equal(overage.headers["anthropic-ratelimit-unified-overage-utilization"], "0.8");
  assert.equal(overage.headers["anthropic-ratelimit-unified-overage-reset"], "1790812800");

  const rejected = rateLimitResponse({
    status: "rejected",
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    overageResetsAt: 1790812800,
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.headers["anthropic-ratelimit-unified-status"], "rejected");
  assert.equal(rejected.headers["anthropic-ratelimit-unified-overage-status"], "rejected");
  assert.equal(rejected.headers["anthropic-ratelimit-unified-overage-reset"], "1790812800");

  const unknown = rateLimitResponse({ status: "allowed_warning", rateLimitType: "seven_day_opus", utilization: 0.5 });
  assert.ok(!Object.keys(unknown.headers).some((header) => header.endsWith("-utilization")));
  const unmappedWindow = rateLimitResponse({
    status: "allowed",
    unifiedWindows: { seven_day_opus: { utilization: 0.3 } },
  });
  assert.equal(unmappedWindow.headers["anthropic-ratelimit-unified-seven_day_opus-utilization"], "0.3");
});

test("drops null and non-finite readings instead of writing \"null\" headers", () => {
  // Claude Code's JSON can carry explicit nulls for a window it no longer has a
  // reading for, and Pi's RateLimitInfo types those fields as optional.
  const response = rateLimitResponse({
    status: "allowed",
    resetsAt: null,
    rateLimitType: "five_hour",
    utilization: null,
    overageStatus: null,
    overageResetsAt: null,
    unifiedWindows: {
      five_hour: { utilization: null, resetsAt: 1789770600 },
      seven_day: null,
    },
  } as never);
  assert.deepEqual(response.headers, {
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-reset": "1789770600",
  });
  assert.ok(!Object.values(response.headers).includes("null"));
});

test("a throwing or rejecting onResponse consumer never fails the turn", async () => {
  const seen: string[] = [];
  // The callback runs on the turn's event loop, so an escaping error would
  // discard the warm process and the reply being streamed.
  assert.doesNotThrow(() =>
    forwardRateLimit({ status: "allowed" }, () => {
      seen.push("sync");
      throw new Error("consumer bug");
    }),
  );
  assert.doesNotThrow(() =>
    forwardRateLimit({ status: "allowed" }, async () => {
      seen.push("async");
      throw new Error("consumer bug");
    }),
  );
  // A rejecting consumer surfaces as an unhandled rejection, which node:test
  // fails the file on, so reaching the assertions proves the guard held.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, ["sync", "async"]);
});

test("forwards once and only when a consumer is registered", async () => {
  const delivered: unknown[] = [];
  assert.doesNotThrow(() => forwardRateLimit({ status: "allowed" }, undefined));
  forwardRateLimit({ status: "allowed_warning", resetsAt: 1789770600 }, (response) => {
    delivered.push(response);
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(delivered.length, 1);
  const [response] = delivered as Array<{ status: number; headers: Record<string, string> }>;
  assert.equal(response.status, 200);
  assert.equal(response.headers["anthropic-ratelimit-unified-status"], "allowed_warning");
});
