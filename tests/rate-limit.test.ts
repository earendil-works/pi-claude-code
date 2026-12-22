import assert from "node:assert/strict";
import test from "node:test";
import { rateLimitResponse } from "../src/rate-limit.ts";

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
