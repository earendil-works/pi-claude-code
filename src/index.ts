import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createClaudeCodeProvider } from "./provider.ts";

function namedProviders() {
  const raw = process.env.PI_CLAUDE_CODE_PROFILES;
  if (!raw) return [];
  const profiles: unknown = JSON.parse(raw);
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
    throw new Error("PI_CLAUDE_CODE_PROFILES must be a JSON object mapping names to absolute directories");
  }
  return Object.entries(profiles).map(([name, configDir]) => createClaudeCodeProvider({ name, configDir }));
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
