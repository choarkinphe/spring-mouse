/**
 * Google usage handlers (Gemini CLI + Antigravity)
 */

import { CLIENT_METADATA } from "../../config/appConstants.js";
import { ANTIGRAVITY_OAUTH_CLIENT, antigravityUserAgent } from "../../providers/shared.js";
import { U, parseResetTime, normalizeCloudCodeProjectId, fetchWithTimeout } from "./shared.js";

// Antigravity API config — urls from registry, oauth client kept here
const ANTIGRAVITY_CONFIG = {
  ...U("antigravity"),
  ...ANTIGRAVITY_OAUTH_CLIENT,
};

// What the app sends on every Code Assist call: its own User-Agent and nothing else.
const antigravityHeaders = (accessToken) => ({
  "Authorization": `Bearer ${accessToken}`,
  "User-Agent": antigravityUserAgent(),
  "Content-Type": "application/json",
});

// The app names only its IDE type when it asks about the account.
const ANTIGRAVITY_LOAD_BODY = { metadata: { ideType: "ANTIGRAVITY" } };

/**
 * Gemini CLI Usage — fetch per-model quota via Cloud Code Assist API.
 * Uses retrieveUserQuota (same endpoint as `gemini /stats`) returning
 * per-model buckets with remainingFraction + resetTime.
 */
export async function getGeminiUsage(accessToken, providerSpecificData, proxyOptions = null) {
  if (!accessToken) {
    return { plan: "Free", message: "Gemini CLI access token not available." };
  }

  try {
    // Resolve project id: prefer connection-stored id, else loadCodeAssist lookup.
    // #1271: OAuth save stores projectId on the connection, not providerSpecificData.
    let projectId = normalizeCloudCodeProjectId(providerSpecificData?.projectId);
    let plan = "Free";

    if (!projectId) {
      const subInfo = await getGeminiSubscriptionInfo(accessToken, proxyOptions);
      projectId = normalizeCloudCodeProjectId(subInfo?.cloudaicompanionProject);
      plan = subInfo?.currentTier?.name || plan;
    }

    if (!projectId) {
      return {
        plan,
        message: "Gemini CLI project ID not available. Reconnect Gemini CLI, or configure a Google Cloud project with Gemini Code Assist access before checking quota.",
      };
    }

    const response = await fetchWithTimeout(
      U("gemini-cli").quotaUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ project: projectId }),
      },
      10000,
      proxyOptions
    );

    if (!response.ok) {
      return { plan, message: `Gemini CLI quota error (${response.status}).` };
    }

    const data = await response.json();
    const quotas = {};

    if (Array.isArray(data.buckets)) {
      for (const bucket of data.buckets) {
        if (!bucket.modelId || bucket.remainingFraction == null) continue;

        const remainingFraction = Number(bucket.remainingFraction) || 0;
        const total = 1000; // Normalized base, matches antigravity convention
        const remaining = Math.round(total * remainingFraction);
        const used = Math.max(0, total - remaining);

        quotas[bucket.modelId] = {
          used,
          total,
          resetAt: parseResetTime(bucket.resetTime),
          remainingPercentage: remainingFraction * 100,
          unlimited: false,
        };
      }
    }

    return { plan, quotas };
  } catch (error) {
    return { message: `Gemini CLI error: ${error.message}` };
  }
}

/**
 * Get Gemini CLI subscription info via loadCodeAssist
 */
async function getGeminiSubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(
      U("gemini-cli").loadCodeAssistUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ metadata: CLIENT_METADATA }),
      },
      10000,
      proxyOptions
    );
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Model ids upstream itself puts in front of this account, in its own order:
 * the agent picker groups, then the tier slots, then the image generators.
 * Aliases and tab/autocomplete models are in `models` but in none of these lists.
 */
function listedAntigravityModelIds(data) {
  const ids = [];
  for (const sort of Array.isArray(data?.agentModelSorts) ? data.agentModelSorts : []) {
    for (const group of Array.isArray(sort?.groups) ? sort.groups : []) {
      if (Array.isArray(group?.modelIds)) ids.push(...group.modelIds);
    }
  }
  const tiers = data?.tieredModelIds;
  if (tiers && typeof tiers === "object") {
    for (const tierIds of Object.values(tiers)) {
      if (Array.isArray(tierIds)) ids.push(...tierIds);
    }
  }
  if (Array.isArray(data?.imageGenerationModelIds)) ids.push(...data.imageGenerationModelIds);
  return [...new Set(ids.filter((id) => typeof id === "string" && id))];
}

// Tiered entries ("gemini-3.8-flash-tiered") come back without a displayName.
function humanizeAntigravityModelId(modelKey) {
  return modelKey
    .replace(/-tiered$/, "")
    .split("-")
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

function antigravityQuotaRow(quotaInfo) {
  const remainingFraction = quotaInfo.remainingFraction || 0;
  // Convert percentage to used/total for UI compatibility
  const total = 1000; // Normalized base
  const remaining = Math.round(total * remainingFraction);
  return {
    used: total - remaining,
    total,
    resetAt: parseResetTime(quotaInfo.resetTime),
    remainingPercentage: remainingFraction * 100,
    unlimited: false,
  };
}

// The plan the account pays for ("Google AI Pro") when it has one; currentTier is
// the product tier ("Antigravity") every served account is on.
function antigravityPlan(subscriptionInfo) {
  return subscriptionInfo?.paidTier?.name || subscriptionInfo?.currentTier?.name || "Unknown";
}

const ANTIGRAVITY_WINDOW_UNIT_SECONDS = { m: 60, h: 3600, d: 86400, w: 604800 };

// Upstream names a bucket's window "5h" / "weekly".
function antigravityWindowSeconds(window) {
  if (window === "weekly") return 604800;
  if (window === "daily") return 86400;
  const match = /^(\d+)([mhdw])$/.exec(typeof window === "string" ? window : "");
  return match ? Number(match[1]) * ANTIGRAVITY_WINDOW_UNIT_SECONDS[match[2]] : null;
}

/**
 * Rows for the allowance pools of a retrieveUserQuotaSummary answer. The limits
 * are per model group, not per model: every model in a group draws on the same
 * 5-hour and weekly bucket, so the buckets are the rows.
 */
function antigravityPoolQuotas(summary) {
  const quotas = {};
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  groups.forEach((group, groupIndex) => {
    const buckets = (Array.isArray(group?.buckets) ? group.buckets : [])
      .filter((bucket) => bucket?.bucketId && !bucket.disabled)
      .map((bucket) => ({ bucket, windowSeconds: antigravityWindowSeconds(bucket.window) }))
      // Shortest window first: it is the one that runs out and comes back soonest.
      .sort((a, b) => (a.windowSeconds ?? Infinity) - (b.windowSeconds ?? Infinity));
    buckets.forEach(({ bucket, windowSeconds }, index) => {
      quotas[bucket.bucketId] = {
        ...antigravityQuotaRow(bucket),
        displayName: bucket.displayName || bucket.bucketId,
        pool: group.displayName || "",
        // Which models share the pool; said once per pool, not on every window.
        ...(index === 0 && group.description ? { poolDescription: group.description } : {}),
        ...(windowSeconds ? { windowSeconds } : {}),
        order: groupIndex * 100 + index,
      };
    });
  });
  return quotas;
}

// Never fails the usage read: an account the summary refuses (403 without a
// licensed tier) or an unreachable endpoint falls back to the per-model listing.
async function getAntigravityPoolQuotas(accessToken, projectId, proxyOptions) {
  if (!ANTIGRAVITY_CONFIG.quotaSummaryApiUrl) return {};
  try {
    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.quotaSummaryApiUrl, {
      method: "POST",
      headers: antigravityHeaders(accessToken),
      body: JSON.stringify(projectId ? { project: projectId } : {}),
    }, 10000, proxyOptions);
    if (!response.ok) return {};
    return antigravityPoolQuotas(await response.json());
  } catch {
    return {};
  }
}

/**
 * Antigravity Usage - Fetch quota from Google Cloud Code API
 */
export async function getAntigravityUsage(accessToken, providerSpecificData, proxyOptions = null) {
  try {
    // Fetch subscription info once — reuse for both projectId and plan
    const subscriptionInfo = await getAntigravitySubscriptionInfo(accessToken, proxyOptions);
    // The project the account is served under: Code Assist names it as an id or as
    // {id, name}; the one kept with the sign-in stands in when it names none.
    const projectId = normalizeCloudCodeProjectId(subscriptionInfo?.cloudaicompanionProject)
      || normalizeCloudCodeProjectId(providerSpecificData?.projectId)
      || null;

    // The account's real limits are the shared pools; the per-model listing below
    // repeats each pool's 5-hour figure on every model and has no weekly window.
    const poolQuotas = await getAntigravityPoolQuotas(accessToken, projectId, proxyOptions);
    if (Object.keys(poolQuotas).length > 0) {
      return {
        plan: antigravityPlan(subscriptionInfo),
        quotas: poolQuotas,
        subscriptionInfo,
      };
    }

    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.quotaApiUrl, {
      method: "POST",
      headers: antigravityHeaders(accessToken),
      body: JSON.stringify({
        ...(projectId ? { project: projectId } : {})
      }),
    }, 10000, proxyOptions);

    if (response.status === 403) {
      return {
        message: "Antigravity quota API access forbidden. Chat may still work.",
        quotas: {}
      };
    }

    if (response.status === 401) {
      return {
        message: "Antigravity quota API authentication expired. Chat may still work.",
        quotas: {}
      };
    }

    if (!response.ok) {
      throw new Error(`Antigravity API error: ${response.status}`);
    }

    const data = await response.json();
    const quotas = {};

    // Parse model quotas (inspired by vscode-antigravity-cockpit)
    const listedModelIds = listedAntigravityModelIds(data);
    if (data.models && listedModelIds.length > 0) {
      // Upstream names the models this account is offered; follow that instead of
      // a local allowlist, which hid every row for a model family released after
      // the list was written (Claude 5.5, Gemini 3.8) and left only the leftovers.
      const shownNames = new Set();
      listedModelIds.forEach((modelKey, order) => {
        const info = data.models[modelKey];
        // `disabled` is a model Google lists but will not serve this account.
        if (!info?.quotaInfo || info.isInternal || info.disabled === true) return;
        const displayName = info.displayName || humanizeAntigravityModelId(modelKey);
        // A tier slot can name a picker model again under another id
        // ("gemini-4-hydrogen-tiered-high" is "Gemini 4 Hydrogen (High)" too): one row a name.
        if (shownNames.has(displayName)) return;
        shownNames.add(displayName);
        quotas[modelKey] = {
          ...antigravityQuotaRow(info.quotaInfo),
          displayName,
          // Upstream's own picker order; the registry cannot rank ids it has never seen.
          order,
        };
      });
    } else if (data.models) {
      // Older responses carry no picker lists: keep the known ids (PROVIDER_MODELS ag ids).
      const importantModels = [
        'gemini-3.7-flash-high',
        'gemini-3.7-flash-medium',
        'gemini-3.7-flash-low',
        'gemini-3.6-flash-high',
        'gemini-3.6-flash-medium',
        'gemini-3.6-flash-low',
        'gemini-3.5-flash-low',
        'gemini-3.5-flash-extra-low',
        'gemini-pro-agent',
        'gemini-3.1-pro-low',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking',
        'gpt-oss-120b-medium',
        // Image generation models
        'gemini-3.1-flash-image',
      ];

      for (const [modelKey, info] of Object.entries(data.models)) {
        // Skip models without quota info
        if (!info.quotaInfo) {
          continue;
        }

        // Skip internal models and non-important models
        if (info.isInternal || !importantModels.includes(modelKey)) {
          continue;
        }

        // Use modelKey as key (matches PROVIDER_MODELS id)
        quotas[modelKey] = {
          ...antigravityQuotaRow(info.quotaInfo),
          displayName: info.displayName || modelKey,
        };
      }
    }

    return {
      plan: antigravityPlan(subscriptionInfo),
      quotas,
      subscriptionInfo,
    };
  } catch (error) {
    console.error("[Antigravity Usage] Error:", error.message, error.cause);
    return { message: `Antigravity error: ${error.message}` };
  }
}

/**
 * Get Antigravity subscription info
 */
async function getAntigravitySubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.loadProjectApiUrl, {
      method: "POST",
      headers: antigravityHeaders(accessToken),
      body: JSON.stringify(ANTIGRAVITY_LOAD_BODY),
    }, 10000, proxyOptions);

    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error("[Antigravity Subscription] Error:", error.message);
    return null;
  }
}
