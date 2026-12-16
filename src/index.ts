import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createClaudeCodeProvider } from "./provider.ts";

function parseJSON(text: string, source: string) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${source}`);
  }
}

function configuredProviders() {
  const file = join(getAgentDir(), "claude-code.json");
  let config;
  try {
    config = parseJSON(readFileSync(file, "utf8"), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    config = {};
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`Expected an object in ${file}`);
  }
  const { includeDefault = true, profiles: configured = {} } = config;
  if (typeof includeDefault !== "boolean") throw new Error(`Expected a boolean includeDefault in ${file}`);
  const override = process.env.PI_CLAUDE_CODE_PROFILES;
  const source = override ? "PI_CLAUDE_CODE_PROFILES" : file;
  const profiles: unknown = override ? parseJSON(override, source) : configured;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
    throw new Error(`Expected a profile map in ${source}`);
  }
  const primary = includeDefault ? createClaudeCodeProvider() : undefined;
  const providers = primary ? [primary] : [];
  for (const [name, value] of Object.entries(profiles)) {
    const configDir = typeof value === "string" && value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
    providers.push(createClaudeCodeProvider({ name, configDir }));
  }
  return { primary, providers };
}

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  const { primary, providers } = configuredProviders();
  for (const provider of providers) pi.registerProvider(provider);

  pi.registerCommand("claude-code-status", {
    description: "Check the Claude Code executable and subscription login",
    handler: async (_args, ctx) => {
      const provider = providers.find((candidate) => candidate.id === ctx.model?.provider) ?? primary;
      if (!provider) {
        ctx.ui.notify(providers.length ? "Select a Claude Code profile first" : "No Claude Code profiles configured", "info");
        return;
      }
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
