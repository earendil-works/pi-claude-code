import type { ProviderResponse } from "@earendil-works/pi-ai";
import type { RateLimitInfo } from "./billing.ts";

const HEADER_PREFIX = "anthropic-ratelimit-unified";
const HTTP_OK = 200;

/** Claude Code's window-name to unified-header abbreviation mapping. */
const WINDOW_ABBREVIATIONS: Readonly<Record<string, string>> = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_overage_included: "7d_oi",
  overage: "overage",
};

/**
 * Emit one header. The values arrive as parsed JSON, so a field the interface
 * calls optional can be `null` at runtime; a `"null"` header value would break
 * the numeric parsing extensions do on the other side.
 */
function set(headers: Record<string, string>, name: string, value: unknown): void {
  if (typeof value === "string" && value) headers[`${HEADER_PREFIX}-${name}`] = value;
  else if (typeof value === "number" && Number.isFinite(value)) {
    headers[`${HEADER_PREFIX}-${name}`] = String(value);
  }
}

/**
 * Rebuild the unified rate-limit headers Pi extensions expect from the built-in
 * Anthropic provider. Status is always 200: a rejected status can still be
 * served from overage, so only the header reports the rejection.
 */
export function rateLimitResponse(info: RateLimitInfo): ProviderResponse {
  const headers: Record<string, string> = {};

  set(headers, "status", info.status);
  set(headers, "reset", info.resetsAt);
  set(headers, "representative-claim", info.rateLimitType);
  set(headers, "overage-status", info.overageStatus);

  // unifiedWindows never includes overage, and a warning Claude Code keeps
  // after losing window readings may arrive without it; the event's own window
  // fills in that case.
  const windows = { ...info.unifiedWindows };
  const { rateLimitType, utilization } = info;
  if (
    rateLimitType &&
    Object.hasOwn(WINDOW_ABBREVIATIONS, rateLimitType) &&
    typeof utilization === "number"
  ) {
    windows[rateLimitType] ??= { utilization, resetsAt: info.resetsAt };
  }
  for (const [name, window] of Object.entries(windows)) {
    const abbreviation = WINDOW_ABBREVIATIONS[name] ?? name;
    set(headers, `${abbreviation}-utilization`, window?.utilization);
    set(headers, `${abbreviation}-reset`, window?.resetsAt);
  }
  // After the windows, so an explicit overage reset wins over the generic one.
  set(headers, "overage-reset", info.overageResetsAt);

  return { status: HTTP_OK, headers };
}

/**
 * Hand a rate-limit update to Pi's `onResponse` hook. The update is advisory, so
 * a consumer that throws synchronously or rejects must not fail the turn — the
 * callback runs inside the turn's event loop, where an escaping error discards
 * the warm Claude Code process along with the reply being streamed.
 */
export function forwardRateLimit(
  info: RateLimitInfo,
  deliver: ((response: ProviderResponse) => void | Promise<void>) | undefined,
): void {
  if (!deliver) return;
  const response = rateLimitResponse(info);
  void Promise.resolve()
    .then(() => deliver(response))
    .catch(() => {});
}
