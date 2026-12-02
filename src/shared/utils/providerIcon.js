import { MAGPIE_ICON, isMagpieProvider } from "open-sse/shared/magpieGateway.js";
// Provider icon paths under /public/providers.
// Alias related brands; session-cache 404s so one miss never spams again.

const ICON_ALIASES = {
  "perplexity-agent": "perplexity",
  "gitlab-duo": "gitlab",
  "vercel-ai-gateway": "vercel",
  "qianwen-token-plan": "qianwen",
  devin: "devin-cli",
  // Both regions ship the same WorkBuddy product; the operator expects one brand
  // mark, so the China channel reuses the official WorkBuddy AI artwork instead of
  // the separate (blue) regional logo.
  workbuddy: "workbuddy-ai",
};

// Runtime only — first 404 remembers id for the whole session
const failedIds = new Set();

function normalizeId(providerId) {
  if (!providerId || typeof providerId !== "string") return "";
  return providerId.trim().toLowerCase();
}

/** Resolve icon file id (after alias). Empty if previously failed this session. */
export function resolveProviderIconId(providerId) {
  const id = normalizeId(providerId);
  if (!id) return "";
  if (failedIds.has(id)) return "";
  const aliased = ICON_ALIASES[id] || id;
  if (failedIds.has(aliased)) return "";
  return aliased;
}

/** `/providers/{id}.png` or null when previously failed. */
export function getProviderIconSrc(providerId) {
  if (providerId === "magpie" || isMagpieProvider(providerId)) return MAGPIE_ICON;
  const id = resolveProviderIconId(providerId);
  if (id === "openai") return "/providers/openai.svg";
  return id ? `/providers/${id}.png` : null;
}

/** Call from img onError so later mounts skip the request. */
export function markProviderIconMissing(providerId) {
  const id = normalizeId(providerId);
  if (id) failedIds.add(id);
  const aliased = ICON_ALIASES[id];
  if (aliased) failedIds.add(aliased);
}
