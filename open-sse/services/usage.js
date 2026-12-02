/**
 * Usage Fetcher - Get usage data from provider APIs
 */

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage, getClaudeLimitResetStatus, claimClaudeLimitReset, invalidateClaudeUsage } from "./usage/claude.js";
import { getCodexUsage, consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "./usage/codex.js";

export { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits };
export { getClaudeLimitResetStatus, claimClaudeLimitReset, invalidateClaudeUsage };
import { getKiroUsage } from "./usage/kiro.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage, getCodeBuddyUsageFor } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getDevinUsage } from "./usage/devin.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getCoreCodeUsage } from "./usage/corecode.js";
import { getMagpieUsage } from "./usage/magpie.js";
import { isMagpieProvider } from "../shared/magpieGateway.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import {
  getIflowUsage,
  getOllamaUsage,
  getGlmUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
} from "./usage/misc.js";

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Object} Usage data with quotas
 */
// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  "gemini-cli": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force }),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions, {
    providerSpecificData: c.providerSpecificData,
    force: c.force,
  }),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  qoder: async (c) => {
    if (c.providerSpecificData?.region != null && c.providerSpecificData.region !== "global") {
      return { message: "Qoder credential region mismatch" };
    }
    // PAT connections must be exchanged before requesting quota.
    const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
    if (!resolved && (c.apiKey || c.accessToken)?.startsWith("pt-")) return { message: "Qoder credential exchange failed" };
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions);
  },
  "qoder-cn": async (c) => {
    const region = c.providerSpecificData?.region;
    if (region != null && region !== "cn") return { message: "Qoder CN credential region mismatch" };
    const credentials = { ...c, providerSpecificData: { ...c.providerSpecificData, region: "cn" } };
    const resolved = await resolveQoderCredentials(credentials, c.proxyOptions).catch(() => null);
    if (!resolved && (c.apiKey || c.accessToken)?.startsWith("pt-")) return { message: "Qoder CN credential exchange failed" };
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, "qoder-cn");
  },
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  glm: (c) => getGlmUsage(c.apiKey, c.provider, c.proxyOptions),
  "glm-cn": (c) => getGlmUsage(c.apiKey, c.provider, c.proxyOptions),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "minimax-cn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "vercel-ai-gateway": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions),
  "codebuddy-cn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "codebuddy-intl": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  // Migration 027 renames those two providers to these ids; the origin a legacy
  // credential was issued by is respected instead of being rewritten.
  workbuddy: (c) => getCodeBuddyUsageFor("workbuddy", c),
  "workbuddy-ai": (c) => getCodeBuddyUsageFor("workbuddy-ai", c),
  "grok-cli": (c) => getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  devin: (c) => getDevinUsage(c, { proxyOptions: c.proxyOptions }),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions),
  "opencode-go": (c) => getOpenCodeGoUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  corecode: (c) => getCoreCodeUsage(c.apiKey, c.proxyOptions),
};

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const { provider, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  const handler = isMagpieProvider(provider) ? getMagpieUsage : USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    force: options.force === true,
  });
}
