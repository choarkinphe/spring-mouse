import { getModelsByProviderId } from "open-sse/config/providerModels.js";

// ─── Constants ───────────────────────────────────────────────────────────────
// Unit-aware snapshots must not reuse legacy normalized rows without units.
export const QUOTA_CACHE_KEY = "quotaCacheData:v3";
export const REFRESH_INTERVAL_MS = 60000;
// Claude usage/quota endpoint rate-limits; poll it less often than other providers
export const CLAUDE_REFRESH_INTERVAL_MS = 600000;
export const DEPLETED_QUOTA_THRESHOLD = 5;
export const AUTO_REFRESH_STORAGE_KEY = "quotaAutoRefresh";
export const CONNECTIONS_PAGE_SIZE = 20;
export const ACCOUNT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
export const ACCOUNT_PAGE_SIZE_MAX = 500;
export const ACCOUNT_FILTER_OPTIONS = [
  { value: "all", label: "All accounts" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Turned off" },
];
export const QUOTA_SORT_OPTIONS = [
  { value: "default", label: "Default quota order" },
  { value: "remaining-asc", label: "% quota: low to high" },
  { value: "remaining-desc", label: "% quota: high to low" },
];

// ─── Pure helpers ─────────────────────────────────────────────────────────────
export function getConnectionLabel(connection) {
  return connection.name?.trim()
    || connection.email?.trim()
    || connection.displayName?.trim()
    || null;
}

export function getConnectionQuotaRemaining(connection, quotaData) {
  const quota = quotaData[connection.id]?.quotas?.[0];
  if (!quota) return Number.POSITIVE_INFINITY;
  if (typeof quota.remaining === "number") return quota.remaining;
  return Number.POSITIVE_INFINITY;
}

// Stable group-by-provider: first-seen provider order, original order within group.
function groupByProviderStable(connections) {
  const seen = new Map();
  for (const conn of connections) {
    const key = conn.provider || "";
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(conn);
  }
  return Array.from(seen.values()).flat();
}

export function sortVisibleConnections(
  connections,
  quotaData,
  expiringFirst,
  providerFilter,
  quotaSortMode,
) {
  if (providerFilter === "codex" && quotaSortMode !== "default") {
    return [...connections].sort((a, b) => {
      const remainingA = getConnectionQuotaRemaining(a, quotaData);
      const remainingB = getConnectionQuotaRemaining(b, quotaData);
      const remainingDiff =
        quotaSortMode === "remaining-asc"
          ? remainingA - remainingB
          : remainingB - remainingA;
      if (remainingDiff !== 0) return remainingDiff;
      return (getConnectionLabel(a) || "").localeCompare(
        getConnectionLabel(b) || "",
      );
    });
  }

  if (!expiringFirst) return groupByProviderStable(connections);

  const getEarliestResetTime = (connection) => {
    const resetTimes = (quotaData[connection.id]?.quotas || [])
      .map((quota) =>
        quota.resetAt
          ? new Date(quota.resetAt).getTime()
          : Number.POSITIVE_INFINITY,
      )
      .filter((time) => Number.isFinite(time));
    return resetTimes.length > 0
      ? Math.min(...resetTimes)
      : Number.POSITIVE_INFINITY;
  };

  return [...connections].sort((a, b) => {
    const expiryDiff = getEarliestResetTime(a) - getEarliestResetTime(b);
    if (expiryDiff !== 0) return expiryDiff;
    return (
      (a.provider || "").localeCompare(b.provider || "") ||
      (getConnectionLabel(a) || "").localeCompare(getConnectionLabel(b) || "")
    );
  });
}

export function buildLoadingState(connections) {
  const nextLoadingState = {};
  connections.forEach((connection) => {
    nextLoadingState[connection.id] = true;
  });
  return nextLoadingState;
}

export function filterQuotaStateByConnections(state, connections) {
  const visibleIds = new Set(connections.map((connection) => connection.id));
  return Object.fromEntries(
    Object.entries(state).filter(([id]) => visibleIds.has(id)),
  );
}

export function getConnectionsPageRange(pagination) {
  if (!pagination.total) {
    return { start: 0, end: 0 };
  }
  const start = (pagination.page - 1) * pagination.pageSize + 1;
  const end = Math.min(pagination.page * pagination.pageSize, pagination.total);
  return { start, end };
}

export function getConnectionsEmptyMessage(totals, providerFilter, accountFilter) {
  if (!totals.eligibleConnections) {
    return {
      icon: "cloud_off",
      title: "No Providers Connected",
      description:
        "Connect to providers with OAuth to track your API quota limits and usage.",
    };
  }
  if (!totals.providerFilteredConnections) {
    return {
      icon: "filter_alt_off",
      title: "No Accounts Match Current Filters",
      description:
        providerFilter === "all"
          ? "Try changing the account status filter to see more quota trackers."
          : `No ${accountFilter === "inactive" ? "turned off" : accountFilter === "active" ? "active" : "matching"} accounts found for ${providerFilter}.`,
    };
  }
  return {
    icon: "filter_alt_off",
    title: "No Accounts On This Page",
    description:
      "Try moving to another page or refreshing the current filters.",
  };
}

export function sortRequestFromExpiringFirst(expiringFirst) {
  return expiringFirst ? "expiring" : "priority";
}

export function getPageSizeLabel(pageSize, isCustomPageSize) {
  return isCustomPageSize ? `Custom: ${pageSize} / page` : `${pageSize} / page`;
}

export function getConnectionsPaginationSummary(pagination) {
  const { start, end } = getConnectionsPageRange(pagination);
  return `Showing ${start}-${end} of ${pagination.total}`;
}

export function getSafePagination(pagination, fallbackPageSize) {
  return (
    pagination || {
      page: 1,
      pageSize: fallbackPageSize,
      total: 0,
      totalPages: 1,
    }
  );
}

export function getSafeTotals(totals, fallbackTotal = 0) {
  return (
    totals || {
      eligibleConnections: fallbackTotal,
      providerFilteredConnections: fallbackTotal,
    }
  );
}

export function shouldResetPage(previousValue, nextValue) {
  return previousValue !== nextValue;
}

export function getPaginationPageValue(dataPagination, fallbackPage) {
  return dataPagination?.page || fallbackPage;
}

export function getProviderOptions(dataProviderOptions) {
  return dataProviderOptions || [];
}

export async function reconcileConnectionsPage(fetchConnections, targetPage) {
  return await fetchConnections(targetPage);
}

export function getQuotaCache() {
  if (typeof window === "undefined") return {};
  try {
    const cached = window.localStorage.getItem(QUOTA_CACHE_KEY);
    return cached ? JSON.parse(cached) : {};
  } catch (error) {
    console.error("Error reading quota cache:", error);
    return {};
  }
}

export function setQuotaCache(connectionId, quotaEntry) {
  if (typeof window === "undefined") return;
  try {
    const cache = getQuotaCache();
    cache[connectionId] = {
      ...quotaEntry,
      cachedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(QUOTA_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.error("Error writing quota cache:", error);
  }
}

/**
 * Format ISO date string to countdown format (inspired by vscode-antigravity-cockpit)
 * @param {string|Date} date - ISO date string or Date object
 * @returns {string} Formatted countdown (e.g., "2d 5h 30m", "4h 40m", "15m") or "-"
 */
export function formatResetTime(date) {
  if (!date) return "-";

  try {
    const resetDate = typeof date === "string" ? new Date(date) : date;
    const now = new Date();
    const diffMs = resetDate - now;

    if (!Number.isFinite(diffMs) || diffMs <= 0) return "-";
    // Distant timestamps are more useful as neutral absolute dates than huge countdowns.
    if (diffMs > 365 * 24 * 60 * 60 * 1000) {
      return resetDate.toISOString().slice(0, 10);
    }

    const totalMinutes = Math.ceil(diffMs / (1000 * 60));
    
    // < 60 minutes: show only minutes
    if (totalMinutes < 60) {
      return `${totalMinutes}m`;
    }
    
    const totalHours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;
    
    // < 24 hours: show hours and minutes
    if (totalHours < 24) {
      return `${totalHours}h ${remainingMinutes}m`;
    }
    
    // >= 24 hours: show days, hours, and minutes
    const days = Math.floor(totalHours / 24);
    const remainingHours = totalHours % 24;
    return `${days}d ${remainingHours}h ${remainingMinutes}m`;
  } catch (error) {
    return "-";
  }
}

/**
 * Get Tailwind color class based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Color name: "green" | "yellow" | "red"
 */
export function getStatusColor(percentage) {
  if (percentage > 70) return "green";
  if (percentage >= 30) return "yellow";
  return "red"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Get status emoji based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Emoji: "🟢" | "🟡" | "🔴"
 */
export function getStatusEmoji(percentage) {
  if (percentage > 70) return "🟢";
  if (percentage >= 30) return "🟡";
  return "🔴"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Calculate remaining percentage
 * @param {number} used - Used amount
 * @param {number} total - Total amount
 * @returns {number} Remaining percentage (0-100)
 */
export function calculatePercentage(used, total) {
  if (!total || total === 0) return 0;
  if (!used || used < 0) return 100;
  if (used >= total) return 0;

  return Math.round(((total - used) / total) * 100);
}

/**
 * Get remaining percentage from a normalized quota row
 * @param {Object} quota - Normalized quota object
 * @returns {number} Remaining percentage (0-100)
 */
export function getRemainingPercentage(quota) {
  if (quota?.remaining !== undefined) {
    return Math.max(0, Math.round(quota.remaining));
  }

  if (quota?.remainingPercentage !== undefined) {
    return Math.round(quota.remainingPercentage);
  }

  return calculatePercentage(quota?.used, quota?.total);
}

// Number(null) / Number("") are zero, but absent quota data is not a zero balance.
function getQuotaNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function formatQuotaCurrency(amount, currency) {
  if (!currency) return amount.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${currency}`;
  }
}

export function formatQuotaBalance(quota) {
  const amount = getQuotaNumber(quota?.balance);
  if (amount === null) return null;
  const currency = typeof quota?.currency === "string" ? quota.currency.trim().toUpperCase() : "";
  return formatQuotaCurrency(amount, currency);
}

function getQuotaUnit(quota) {
  return typeof quota?.unit === "string" ? quota.unit.trim() : "";
}

export function getQuotaWindowLabel(quotaType, windowSeconds) {
  const seconds = getQuotaNumber(windowSeconds);
  const review = quotaType.startsWith("review_");
  let label;
  if (seconds === 604800) label = "周额度";
  else if (seconds === 86400) label = "24 小时额度";
  else if (seconds > 0 && seconds % 3600 === 0) label = `${seconds / 3600} 小时额度`;
  else if (seconds > 0 && seconds % 60 === 0) label = `${seconds / 60} 分钟额度`;
  else if (seconds > 0) label = `${seconds} 秒额度`;
  else label = quotaType.endsWith("weekly") ? "次额度窗口" : "主额度窗口";
  return review ? `代码审查 · ${label}` : label;
}

/** Used / total in the provider's unit, or its actual currency balance. */
export function formatQuotaAmount(quota) {
  const balance = formatQuotaBalance(quota);
  if (balance !== null) return balance;

  const used = getQuotaNumber(quota?.used);
  const total = getQuotaNumber(quota?.total);
  if (used === null || (total === null && !quota?.unlimited)) return null;

  const unit = getQuotaUnit(quota);
  const unlimited = quota?.unlimited ?? (total === 0);
  const usedLabel = used.toLocaleString();
  const totalLabel = unlimited ? "∞" : total.toLocaleString();
  // Only explicit metadata identifies percentages; a count can also total 100.
  if (unit === "%") {
    const dollar = dollarAppendix(quota);
    return `${usedLabel}% / ${totalLabel}${unlimited ? "" : "%"}${dollar ? ` (${dollar})` : ""}`;
  }
  if (quota?.currency) {
    const currency = String(quota.currency).trim().toUpperCase();
    return `${formatQuotaCurrency(used, currency)} / ${unlimited ? "∞" : formatQuotaCurrency(total, currency)}`;
  }
  return `${usedLabel} / ${totalLabel}${unit ? ` ${unit}` : ""}`;
}

// Percentage quotas that carry a per-window dollar ceiling (OpenCode Go plan
// limits) get the dollar figure appended: "25% / 100% ($15.00 / $60.00)".
function dollarAppendix(quota) {
  const usedUsd = getQuotaNumber(quota?.usedUsd);
  const totalUsd = getQuotaNumber(quota?.totalUsd);
  if (usedUsd === null || totalUsd === null || totalUsd <= 0) return null;
  return `${formatQuotaCurrency(usedUsd, "USD")} / ${formatQuotaCurrency(totalUsd, "USD")}`;
}

/** Remaining amount for counted quotas, percentage for percentage-only quotas. */
export function formatRemainingQuota(quota) {
  const balance = formatQuotaBalance(quota);
  if (balance !== null) return balance;

  const used = getQuotaNumber(quota?.used);
  const total = getQuotaNumber(quota?.total);
  const unit = getQuotaUnit(quota);
  const absoluteRemaining = getQuotaNumber(quota?.absoluteRemaining);
  if (absoluteRemaining !== null && unit && unit !== "%") {
    return `${Math.max(0, absoluteRemaining).toLocaleString()} ${unit}`;
  }
  if (((unit && unit !== "%") || quota?.currency) && used !== null && total > 0) {
    // A percentage-only quota with a dollar ceiling keeps its % as the
    // remaining figure; the dollars are context, not a second balance.
    if (unit === "%" && getQuotaNumber(quota?.totalUsd) !== null) {
      // fall through to the percentage branches below
    } else {
      const remaining = Math.max(0, total - used);
      return quota?.currency
        ? formatQuotaCurrency(remaining, String(quota.currency).trim().toUpperCase())
        : `${remaining.toLocaleString()} ${unit}`;
    }
  }

  const explicitRemaining = getQuotaNumber(quota?.remaining) ?? getQuotaNumber(quota?.remainingPercentage);
  if (explicitRemaining !== null) return `${Math.max(0, Math.round(explicitRemaining))}%`;
  if (used !== null && total > 0) return `${calculatePercentage(used, total)}%`;
  return null;
}

/** Primary quota text always answers how much remains; totals belong in details. */
export function formatQuotaRemainingLabel(quota) {
  if (quota?.spend === true) {
    const spent = formatQuotaBalance(quota) ?? formatQuotaAmount(quota);
    return spent === null ? "消费暂不可用" : `已用 ${spent}`;
  }
  const remaining = formatRemainingQuota(quota);
  if (remaining === null) return "余量暂不可用";
  return `${formatQuotaBalance(quota) !== null ? "余额" : "余量"} ${remaining}`;
}

export function getQuotaVisibilityKey(quota) {
  if (!quota || typeof quota !== "object") return "";
  return String(quota.modelKey || quota.name || "").trim();
}

function getProviderHiddenQuotaSet(provider, quotaVisibility) {
  const hidden = quotaVisibility?.[provider]?.hidden;
  return new Set(Array.isArray(hidden) ? hidden.map(String) : []);
}

export function filterQuotasByVisibility(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility);
  if (hidden.size === 0) return quotas;
  return quotas.filter((quota) => !hidden.has(getQuotaVisibilityKey(quota)));
}

export function getHiddenQuotaRows(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility);
  if (hidden.size === 0) return [];
  return quotas.filter((quota) => hidden.has(getQuotaVisibilityKey(quota)));
}

/**
 * Parse provider-specific quota structures into normalized array
 * @param {string} provider - Provider name (github, antigravity, codex, kiro, claude)
 * @param {Object} data - Raw quota data from provider
 * @returns {Array<Object>} Normalized quota objects with { name, used, total, resetAt }
 */
export function parseQuotaData(provider, data) {
  if (!data || typeof data !== "object") return [];

  const normalizedQuotas = [];

  try {
    switch (provider.toLowerCase()) {
      case "github":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "antigravity":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([modelKey, quota]) => {
            // A pool row is one window of a model group's shared allowance.
            const pool = typeof quota.pool === "string" ? quota.pool.replace(/\s+models$/i, "") : "";
            const windowLabel = quota.windowSeconds ? getQuotaWindowLabel(modelKey, quota.windowSeconds) : quota.displayName;
            normalizedQuotas.push({
              name: pool ? `${pool} · ${windowLabel || modelKey}` : quota.displayName || modelKey,
              quotaSource: Object.hasOwn(quota, "pool") ? "account-pool" : "model-directory",
              ...(quota.poolDescription
                ? { description: `包含：${String(quota.poolDescription).replace(/^Models within this group:\s*/i, "")}` }
                : {}),
              modelKey: modelKey, // Keep modelKey for sorting
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              ...(Number.isFinite(quota.order) ? { order: quota.order } : {}),
            });
          });
        }
        break;

      case "codex":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            normalizedQuotas.push({
              name: quotaType,
              displayName: getQuotaWindowLabel(quotaType, quota.windowSeconds),
              windowSeconds: quota.windowSeconds,
              used: quota.used,
              total: quota.total,
              remaining: quota.remaining,
              unit: quota.unit || "%", // Older Codex payloads predate unit metadata.
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "opencode-go":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            const row = {
              name: quota.displayName || quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining,
              remainingPercentage: quota.remainingPercentage,
              unit: quota.unit || "%",
              resetAt: quota.resetAt || null,
            };
            // When the account's plan is known, the usage service attaches a
            // dollar ceiling per window (per-plan monthly allowance × share).
            // Keep percentage as the progress bar; show dollars in the amount.
            if (typeof quota.totalUsd === "number" && Number.isFinite(quota.totalUsd) && quota.totalUsd > 0) {
              row.usedUsd = quota.usedUsd;
              row.totalUsd = quota.totalUsd;
              row.currency = "USD";
              row.description = `该档位最大单模型月度额度 $${quota.totalUsd}（当前窗口按此折算）；账户整体窗口以百分比为准。`;
            }
            normalizedQuotas.push(row);
          });
        }
        break;

      case "kiro":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            normalizedQuotas.push({
              name: quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "qoder":
      case "qoder-cn":
        // Qoder ships a `user` quota and (optionally) an `organization`
        // quota, both with same shape: {total, used, remaining, unit, resetAt}.
        // Skip an organization bucket when its total is 0 — most personal
        // Qoder accounts won't have one and rendering "0/0" is misleading.
        // Keep absolute credits separate from the percentage consumed by the UI.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            if (quotaType === "organization" && (!quota || (Number(quota.total) || 0) === 0)) {
              return;
            }
            normalizedQuotas.push({
              name: quotaType === "user" ? "Personal" : quotaType === "organization" ? "Organization" : quotaType === "addOn" ? "附加积分" : quotaType,
              displayName: quota.displayName,
              description: quota.description,
              dedicated: quota.dedicated === true,
              used: quota.used,
              total: quota.total,
              absoluteRemaining: quota.remaining,
              unlimited: false,
              isQuotaExceeded: data.isQuotaExceeded,
              unit: quota.unit,
              // Qoder returns year 9999 without a confirmed expiry meaning.
              // Keep it in the raw response, but do not present it as a reset date.
              resetAt: quota.resetAt && new Date(quota.resetAt).getUTCFullYear() !== 9999 ? quota.resetAt : null,
            });
          });
        }
        break;

      case "claude":
        if (data.message) {
          // Handle error message case
          normalizedQuotas.push({
            name: "error",
            used: 0,
            total: 0,
            resetAt: null,
            message: data.message,
          });
        } else if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "vercel-ai-gateway":
        // The legacy Remaining (USD) row stores balance in `used`, not spending.
        // Preserve the ratio metadata and expose the money amount without inversion.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              balance: quota.balance ?? (name === "Remaining (USD)" ? quota.used : undefined),
              currency: quota.currency || "USD",
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      // workbuddy* are the ids migration 027 writes; the codebuddy* ids remain
      // for installs that have not migrated yet.
      case "workbuddy":
      case "workbuddy-ai":
      case "codebuddy-cn":
      case "codebuddy-intl":
        // CodeBuddy mixes recurring refill packs ("Monthly"/"Weekly"/...) with
        // one-shot bonus packs ("Bonus Pack N"). Forward `recurring` so the UI
        // can show "Expires in" for bonus packs (whose resetAt is a hard
        // expiry, not a refresh) instead of "Reset in".
        // Both gateways (copilot.tencent.com / codebuddy.ai) meter in credits
        // rather than request counts, so carry the unit through for the UI to
        // render "1,000 / 1,000 积分" instead of a bare percentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: "积分",
              resetAt: quota.resetAt || null,
              recurring: quota.recurring !== false,
            });
          });
        }
        break;

      case "grok-cli":
        // Grok Build credits (on-demand window + prepaid balance).
        // Do NOT forward absolute `remaining` — getRemainingPercentage treats
        // it as a 0–100 percentage (same as Qoder). Use remainingPercentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "kimi":
        // Weekly / Ratelimit from /v1/usages. Prefer remainingPercentage only.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "deepseek":
        // Credit balance — remainingPercentage only (no absolute remaining).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              balance: quota.balance,
              currency: quota.currency,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "corecode":
        // Prepaid USD balance (new-api billing) + cumulative spend rows.
        // `spend` marks a "money used, no cap" row: show the amount spent,
        // never "unlimited" or a remaining percentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              balance: quota.balance,
              currency: quota.currency,
              spend: quota.spend === true,
              unlimited: quota.unlimited === true,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "ollama":
        // Session (5h) / Weekly (7d) usage % from ollama.com/api/usage.
        // remainingPercentage only — no absolute remaining (UI treats remaining as %).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      default:
        // Generic fallback for unknown providers
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
            });
          });
        }
    }
  } catch (error) {
    console.error(`Error parsing quota data for ${provider}:`, error);
    return [];
  }

  // Sort quotas according to PROVIDER_MODELS order
  const modelOrder = getModelsByProviderId(provider);
  if (modelOrder.length > 0) {
    const orderMap = new Map(modelOrder.map((m, i) => [m.id, i]));
    
    normalizedQuotas.sort((a, b) => {
      // An upstream-supplied order wins: the registry ranks unknown ids last, which
      // would push an account's newest models below the ones it happens to know.
      if (Number.isFinite(a.order) && Number.isFinite(b.order)) return a.order - b.order;
      // Use modelKey for antigravity, otherwise use name
      const keyA = a.modelKey || a.name;
      const keyB = b.modelKey || b.name;
      const orderA = orderMap.get(keyA) ?? 999;
      const orderB = orderMap.get(keyB) ?? 999;
      return orderA - orderB;
    });
  }

  return normalizedQuotas;
}
