import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getClaudeStatus } from "./claude-cli.ts";
import { attachClaudeMemBridge, claudeMemConfigFromEnv } from "./claude-mem.ts";
import { claudeCodeEnv, createClaudeCodeProvider } from "./provider.ts";

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createClaudeCodeProvider());

  pi.registerCommand("claude-code-status", {
    description: "Check the Claude Code executable and subscription login",
    handler: async (_args, ctx) => {
      const status = await getClaudeStatus(claudeCodeEnv(), ctx.signal);
      if (!status.available || !status.loggedIn) {
        ctx.ui.notify(status.detail ?? "Claude Code is not ready", "error");
        return;
      }
      const plan = status.plan ? ` (${status.plan})` : "";
      ctx.ui.notify(`Claude Code is installed and logged in${plan}`, "info");
    },
  });

  attachClaudeMemBridge(pi, () => claudeMemConfigFromEnv());
}

export { createClaudeCodeProvider } from "./provider.ts";
export { streamClaudeCode } from "./stream.ts";
export {
  attachClaudeMemBridge,
  buildClaudeMemMcpConfig,
  CLAUDE_MEM_DEFAULT_WORKER_URL,
  CLAUDE_MEM_HOSTED_MCP_URL,
  CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL,
  CLAUDE_MEM_MCP_COMMAND,
  CLAUDE_MEM_USER_AGENT,
  ClaudeMemClient,
  claudeMemConfigFromEnv,
  createClaudeMemClient,
  extractTimelineObservationIds,
  filterRowsByProject,
  formatClaudeMemContextBlock,
  isLoopbackHostname,
  redactString,
  resolveEffectiveProject,
  scrubPrivateTags,
  tryRedactSecrets,
  tryRedactString,
  validateProject,
  validateWorkerUrl,
  type ClaudeMemConfig,
  type ClaudeMemMcpPreset,
  type ClaudeMemRecallResult,
  type ClaudeMemRecord,
  type ClaudeMemResponse,
  type ClaudeMemSearchData,
  type ClaudeMemTimelineData,
} from "./claude-mem.ts";
