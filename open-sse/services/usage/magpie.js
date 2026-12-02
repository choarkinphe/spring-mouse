// yetone/magpie v0.1.5342: internal/gateway/{key_limit,usage_api}.go,
// internal/budget/budget.go (Status) and internal/usage/usage.go (Summary).
import { normalizeMagpieBaseUrl } from "../../shared/magpieGateway.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const PLAN = "Magpie";
const isAmount = (n) => Number.isFinite(n) && n >= 0;
const failure = (message) => ({ plan: PLAN, error: message, message });

async function readJson(url, key, proxyOptions) {
  // Keep the deadline active while reading the body, not only until headers arrive.
  const signal = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await proxyAwareFetch(url, {
      method: "GET", redirect: "manual", cache: "no-store", signal,
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    }, proxyOptions);
    if (response.ok) return await response.json();
    await response.body?.cancel().catch(() => {});
  } catch {
    // URLs, response bodies and transport errors can contain credentials.
    throw new Error(signal.aborted ? "Magpie request timed out." : response?.ok
      ? "Magpie did not return readable JSON." : "Could not reach the Magpie gateway.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Magpie denied access (HTTP ${response.status}). Check the gateway key and its permissions.`);
  }
  throw new Error(`Magpie returned HTTP ${response.status}.`);
}

function addLimits(quotas, limits, scope) {
  for (const [i, limit] of limits.entries()) {
    if (!limit || typeof limit !== "object") continue;
    let window = limit.period;
    if ((window === "hours" || window === "days") && Number.isInteger(limit[window])) window = `${limit[window]} ${window}`;
    if (window === "account" && limit.accountWindow) window = `account ${limit.accountWindow}`;
    const models = Array.isArray(limit.models) && limit.models.length ? ` · ${limit.models.join(", ")}` : "";
    const label = `${scope} #${i + 1}${window ? ` · ${window}` : ""}${models}`;
    const reset = limit.reset;
    const resetAt = limit.period !== "total" && !limit.resetUnknown && typeof reset === "string"
      && !reset.startsWith("0001-") && Number.isFinite(Date.parse(reset)) ? reset : null;
    for (const [used, total, unit] of [[limit.tokens, limit.tokenLimit, "tokens"], [limit.cost, limit.costLimit, "USD"]]) {
      // A zero/omitted cap means this dimension isn't capped. A missing counter
      // is unknown, not zero; the generic quota UI would turn it into 100% left.
      if (isAmount(total) && total > 0 && isAmount(used)) quotas[`${label} · ${unit}`] = { used, total, unit, resetAt };
    }
  }
}

function todaySummary(data) {
  if (data?.period !== "today") return null;
  const parts = [];
  if (isAmount(data.calls)) parts.push(`${data.calls} requests`);
  if (isAmount(data.input) && isAmount(data.output)) parts.push(`${data.input + data.output} input/output tokens`);
  if (isAmount(data.cost)) parts.push(`${data.cost} USD priced cost`);
  if (isAmount(data.unpriced) && data.unpriced > 0) parts.push(`${data.unpriced} unpriced requests`);
  return parts.length ? `Gateway-wide today (all keys): ${parts.join(", ")}.` : null;
}

export async function getMagpieUsage({ apiKey, providerSpecificData, proxyOptions }) {
  const base = normalizeMagpieBaseUrl(providerSpecificData?.baseUrl);
  const key = typeof apiKey === "string" && apiKey.trim();
  if (!base) return failure("Magpie gateway base URL is invalid or missing.");
  if (!key) return failure("Magpie gateway key is missing.");

  let data;
  try {
    data = await readJson(`${base}/magpie/limit`, key, proxyOptions);
  } catch (err) {
    return failure(err.message);
  }
  if (typeof data?.limited !== "boolean") return { plan: PLAN, message: "Magpie did not report the gateway key's budget status." };

  const quotas = {};
  const own = Array.isArray(data.limits) && data.limits.length ? data.limits : data.limit ? [data.limit] : [];
  const issuer = Array.isArray(data.issuerLimits) ? data.issuerLimits : [];
  if (data.limited) addLimits(quotas, own, "Gateway key");
  addLimits(quotas, issuer, "Shared issuer budget");
  if (Object.keys(quotas).length) return { plan: PLAN, quotas };
  if (data.limited || own.length || issuer.length || (data.issuerLimits != null && !Array.isArray(data.issuerLimits))) {
    return { plan: PLAN, message: "Magpie did not report a usable amount for the gateway key's budget." };
  }

  // No *budget* is not necessarily full access: models and accounts can still
  // be restricted. Never query the gateway-wide summary merely to fill a row.
  let message = "No token or spending budget is set for this gateway key.";
  if (data.full === true && !data.heldTo?.length) {
    try {
      const summary = todaySummary(await readJson(`${base}/magpie/usage?period=today`, key, proxyOptions));
      message += ` ${summary || "Gateway-wide usage today is unavailable."}`;
    } catch (err) {
      message += ` Gateway-wide usage today is unavailable: ${err.message}`;
    }
  }
  // The dashboard summary recognizes total: 0 as unlimited. The detailed card
  // uses message instead, so no zero spend or percentage has to be invented.
  return { plan: PLAN, quotas: { "Gateway key budget": { unlimited: true, total: 0 } }, message };
}
