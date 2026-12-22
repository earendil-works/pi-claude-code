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
 * Rebuild the unified rate-limit headers Pi extensions expect from the built-in
 * Anthropic provider. Status is always 200: a rejected status can still be
 * served from overage, so only the header reports the rejection.
 */
export function rateLimitResponse(info: RateLimitInfo): ProviderResponse {
  const headers: Record<string, string> = {};
  const set = (name: string, value: string | number | undefined) => {
    if (value !== undefined) headers[`${HEADER_PREFIX}-${name}`] = String(value);
  };

  set("status", info.status);
  set("reset", info.resetsAt);
  set("representative-claim", info.rateLimitType);
  set("overage-status", info.overageStatus);

  // unifiedWindows never includes overage, and a warning Claude Code keeps
  // after losing window readings may arrive without it; the event's own window
  // fills in that case.
  const windows = { ...info.unifiedWindows };
  const { rateLimitType, utilization } = info;
  if (
    rateLimitType &&
    Object.hasOwn(WINDOW_ABBREVIATIONS, rateLimitType) &&
    utilization !== undefined
  ) {
    windows[rateLimitType] ??= { utilization, resetsAt: info.resetsAt };
  }
  for (const [name, window] of Object.entries(windows)) {
    const abbreviation = WINDOW_ABBREVIATIONS[name] ?? name;
    set(`${abbreviation}-utilization`, window?.utilization);
    set(`${abbreviation}-reset`, window?.resetsAt);
  }
  // After the windows, so an explicit overage reset wins over the generic one.
  set("overage-reset", info.overageResetsAt);

  return { status: HTTP_OK, headers };
}
