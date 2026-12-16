import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createClaudeCodeProvider } from "./provider.ts";

function namedProviders() {
  const override = process.env.PI_CLAUDE_CODE_PROFILES;
  const source = override ? "PI_CLAUDE_CODE_PROFILES" : join(getAgentDir(), "claude-code.json");
  let profiles: unknown;
  try {
    profiles = override ? JSON.parse(override) : JSON.parse(readFileSync(source, "utf8"))?.profiles;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${source}`);
    throw error;
  }
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
    throw new Error(`Expected a profile map in ${source}`);
  }
  return Object.entries(profiles).map(([name, value]) => {
    const configDir = typeof value === "string" && value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
    return createClaudeCodeProvider({ name, configDir });
  });
}

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  const primary = createClaudeCodeProvider();
  const providers = [primary, ...namedProviders()];
  for (const provider of providers) pi.registerProvider(provider);

  pi.registerCommand("claude-code-status", {
    description: "Check the Claude Code executable and subscription login",
    handler: async (_args, ctx) => {
      const provider = providers.find((candidate) => candidate.id === ctx.model?.provider) ?? primary;
      const status = await provider.checkStatus(ctx.signal);
      if (!status.available || !status.loggedIn) {
        ctx.ui.notify(status.detail ?? "Claude Code is not ready", "error");
        return;
      }
      const plan = status.plan ? ` (${status.plan})` : "";
      ctx.ui.notify(`Claude Code is installed and logged in${plan}`, "info");
    },
  });
}

export { createClaudeCodeProvider } from "./provider.ts";
export { streamClaudeCode } from "./stream.ts";
