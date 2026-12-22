import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getClaudeStatus } from "./claude-cli.ts";
import { modelSwitchKey, substitutedModel } from "./model-catalog.ts";
import { claudeCodeEnv, createClaudeCodeProvider, PROVIDER_ID } from "./provider.ts";

export default function claudeCodeExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createClaudeCodeProvider());

  let announced: string | undefined;
  const resetAnnounced = () => {
    announced = undefined;
  };
  pi.on("session_start", resetAnnounced);
  pi.on("session_tree", resetAnnounced);
  pi.on("model_select", resetAnnounced);
  pi.on("message_end", (event, ctx) => {
    const { message } = event;
    if (message.role !== "assistant" || message.provider !== PROVIDER_ID) return;
    if (message.stopReason === "aborted") return;
    if (message.stopReason === "error" && !message.responseModel && !message.responseId) return;
    const served = substitutedModel(message.model, message.responseModel);
    const change = served && modelSwitchKey(message.model, served);
    if (change && change !== announced) {
      ctx.ui.notify(`Claude switched models: ${served} answered instead of ${message.model}`, "warning");
    }
    announced = change;
  });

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
}

export { createClaudeCodeProvider } from "./provider.ts";
export { streamClaudeCode } from "./stream.ts";
