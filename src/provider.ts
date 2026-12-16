import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createProvider, type AuthContext, type ProviderEnv } from "@earendil-works/pi-ai";
import { discoverClaudeModels, getClaudeStatus, LOGIN_HINT, POWERSHELL_ENV } from "./claude-cli.ts";
import { API_ID, createModelCatalog, PROVIDER_ID } from "./model-catalog.ts";
import { streamClaudeCode } from "./stream.ts";

const PROVIDER_ENV_NAMES = [
  "PI_CLAUDE_CODE_COMMAND",
  "PI_CLAUDE_CODE_CONFIG_DIR",
  "CLAUDE_CONFIG_DIR",
  POWERSHELL_ENV,
] as const;

async function providerEnvironment(ctx: AuthContext): Promise<ProviderEnv | undefined> {
  const env: ProviderEnv = {};
  await Promise.all(
    PROVIDER_ENV_NAMES.map(async (name) => {
      const value = await ctx.env(name);
      if (value !== undefined) env[name] = value;
    }),
  );
  return Object.keys(env).length ? env : undefined;
}

export function createClaudeCodeProvider(profile?: { name: string; configDir: string }) {
  if (profile && (
    !/^[a-z0-9][a-z0-9_-]*$/.test(profile.name) ||
    typeof profile.configDir !== "string" || !isAbsolute(profile.configDir) || profile.configDir.includes("\0")
  )) {
    throw new Error("Claude Code profiles require lowercase IDs and absolute config directories");
  }
  const id = profile ? `${PROVIDER_ID}-${profile.name}` : PROVIDER_ID;
  const catalog = createModelCatalog(id);
  // A shell-wide OAuth token would silently select the same account for every directory.
  const fixedEnv = profile ? {
    PI_CLAUDE_CODE_CONFIG_DIR: profile.configDir,
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "",
    CLAUDE_CODE_OAUTH_SCOPES: "",
  } : undefined;
  // Pi only supplies provider-scoped settings through auth hooks. Keep discovery and status local to this instance.
  let lastProviderEnv: ProviderEnv | undefined;
  const claudeCodeEnv = () => ({ ...process.env, ...lastProviderEnv, ...fixedEnv });
  const checkStatus = (signal?: AbortSignal) => getClaudeStatus(claudeCodeEnv(), signal);
  const stream: typeof streamClaudeCode = (model, context, options) =>
    streamClaudeCode(model, context, fixedEnv ? { ...options, env: { ...options?.env, ...fixedEnv } } : options, catalog);
  let discoveredIds: Set<string> | undefined;
  const externalOAuthMarker = () => ({
    type: "oauth" as const,
    access: "claude-code-external",
    refresh: "claude-code-external",
    expires: Date.now() + 365 * 24 * 60 * 60 * 1_000,
  });
  const provider = createProvider({
    id,
    name: profile ? `Claude Code (${profile.name})` : "Claude Code Subscription (Experimental)",
    baseUrl: "process://claude-code",
    auth: {
      apiKey: {
        name: profile ? `Claude Code login (${profile.name})` : "Claude Code login",
        // Report the external Claude Code subscription as OAuth-shaped auth so
        // Pi can label list-price accounting as "(sub)". Requests still resolve
        // through this ambient method; credentials remain owned by Claude Code.
        async check({ ctx, signal }) {
          // Probing an unconfigured profile can create its directory on a new machine.
          if (profile && !existsSync(profile.configDir)) return undefined;
          lastProviderEnv = await providerEnvironment(ctx);
          const status = await checkStatus(signal);
          // Only report the provider as configured when Claude Code is
          // installed and logged in, so Pi hides its models otherwise.
          if (!status.available || !status.loggedIn) return undefined;
          return {
            type: status.subscription ? "oauth" : "api_key",
            source: status.subscription ? `Claude Code ${status.plan ?? "subscription"}` : "Claude Code CLI",
          };
        },
        async resolve({ ctx, signal }) {
          signal.throwIfAborted();
          const providerEnv = await providerEnvironment(ctx);
          lastProviderEnv = providerEnv;
          return {
            auth: { apiKey: "external-process" },
            env: fixedEnv ? { ...providerEnv, ...fixedEnv } : providerEnv,
            source: "Claude Code CLI",
          };
        },
      },
      // Metadata marker for Pi's subscription-aware UI. This is deliberately
      // not the request auth path and never imports Claude Code credentials.
      // Login and logout are handled by the Claude Code CLI itself.
      oauth: {
        name: profile ? `Claude Code subscription (${profile.name})` : "Claude Code subscription (managed by Claude Code)",
        isSubscription: true,
        async login() {
          if (profile) {
            throw new Error(`Set CLAUDE_CONFIG_DIR to the directory for ${id} and run \`claude auth login\` in a terminal.`);
          }
          throw new Error(
            "Claude Code manages its own login. Run `claude auth login` in a terminal instead; " +
              "this provider uses it automatically.",
          );
        },
        async refresh(_credential, signal) {
          const status = await checkStatus(signal);
          if (!status.subscription) throw new Error(status.detail ?? LOGIN_HINT);
          return externalOAuthMarker();
        },
        async toAuth() {
          return { apiKey: "external-process" };
        },
      },
    },
    models: catalog.models,
    async fetchModels({ signal }) {
      if (profile && !existsSync(profile.configDir)) return [];
      const models = (await discoverClaudeModels(claudeCodeEnv(), signal)).map(catalog.modelFromDiscovery);
      discoveredIds = new Set(models.map((model) => model.id));
      return models;
    },
    filterModels(models) {
      const ids = discoveredIds;
      return ids ? models.filter((model) => ids.has(model.id)) : models;
    },
    api: { stream, streamSimple: stream },
  });
  return Object.assign(provider, { checkStatus });
}

export { API_ID, PROVIDER_ID };
