import { recordRoutingDuration } from "@/lib/system/concurrency.js";
import { getModelSyncSnapshot } from "@/lib/db/repos/modelSyncRepo.js";
import { getAntigravityEffort, nearestAntigravityEffort, selectAntigravityVariant } from "open-sse/services/antigravityModels.js";
import { stripThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import { PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getApiKeyByValue, getProviderConnections, getProviderConnectionById, updateProviderConnection, updateProviderConnectionHealth, getSettings, getMouses, getMouseExecutionDetails } from "@/lib/localDb";
import { validateApiKey } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, getModelLockKey } from "open-sse/services/accountFallback.js";
import { CODEBUDDY_VERIFICATION, MAX_RATE_LIMIT_COOLDOWN_MS, SSE_ERROR_ORIGINS, ACCOUNT_HEADER_TIMEOUT_COOLDOWN_MS, ACCOUNT_HEADER_TIMEOUT_MAX_COOLDOWN_MS, ACCOUNT_HEADER_TIMEOUT_RESET_MS } from "open-sse/config/errorConfig.js";
import { checkApiKeyQuota } from "@/lib/apiKeyQuota.js";
import { acquireApiKeyRateSlot, resolveApiKeyRateLimit, recordApiKeyActivity } from "@/lib/apiKeyRateLimit.js";
import { errorResponse, normalizeErrorStatus } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { supportsMouseExecution } from "@/shared/constants/mouseSupport.js";
import { PROVIDERS } from "open-sse/config/providers.js";
import * as log from "../utils/logger.js";
import { recordApiKeyRejection } from "./ingressUsage.js";
import { API_KEY_REJECTIONS } from "@/shared/utils/usageError.js";
import { canAccessWithTags, getModelAccessTags, normalizeAccessTags } from "@/shared/utils/accessTags.js";
import { isScheduleActive, describeSchedule } from "@/shared/utils/schedule.js";
import { incrementHotCounter } from "@/lib/redis/hotCache.js";
import { getStickyAssignment, claimStickyAssignment } from "@/lib/redis/stickyAssignments.js";
import { estimateRequestWeight, getRequestWeightLimit, getConnectionConcurrencyLimit, reserveConnectionSlot, RoutingQueueTimeoutError } from "@/lib/redis/connectionSlots.js";
import { getProviderModelBreaker, getModelOverloadThrottle } from "./providerBreaker.js";
import { isTunnelConnected } from "@/lib/mouse/tunnel.js";
import { getMeasuredCapabilitiesForConnection } from "open-sse/providers/capabilities.js";
import { hasWorkBuddyRestriction, isWorkBuddyRestriction } from "open-sse/shared/workbuddyRestriction.js";
import { WORKBUDDY_RESTRICTION } from "open-sse/config/errorConfig.js";
import { DEVIN } from "open-sse/config/devin.js";
import { parseDevinQuotaReset, isDevinQuotaExhausted } from "open-sse/shared/devin/rateLimit.js";
import { classifyQoderLimit, qoderLimitCooldown } from "open-sse/shared/qoder/limits.js";
import { requiresWorkBuddyAuthorization } from "open-sse/config/workbuddy.js";

// Account selection is deliberately lock-free. The old per-provider mutex made
// every request wait behind a SQLite read and a lastUsedAt write. Assignment
// state is now kept in memory for sticky sessions, while non-sticky rotation
// uses a Redis counter when available.
const providerUserAssignments = new Map();
const providerLocalCursors = new Map();
const MAX_USER_ASSIGNMENTS_PER_PROVIDER = 1000;

// Retain model-specific history after the cooldown expires: recovery should
// admit one real request before exposing the account to full concurrency again.
function headerTimeoutState(connection, model, now = Date.now()) {
  const key = model || "__all";
  const states = connection?.headerTimeouts;
  const state = states && Object.hasOwn(states, key) ? states[key] : null;
  return state?.failures > 0 && now - state.lastFailureAt < ACCOUNT_HEADER_TIMEOUT_RESET_MS
    ? state : null;
}

// How long a request may sit in the model-overload queue before it gives up and
// reports "upstream busy". Waiting a few seconds is strictly better than the old
// behaviour for a busy model: it used to reject immediately after the account
// pool had been locked, which is why "rejected" was the largest failure class in
// production. Kept below the concurrency queue timeout on purpose.
const DEFAULT_OVERLOAD_WAIT_MS = positiveEnvMs(process.env.SPRING_MOUSE_OVERLOAD_WAIT_MS, 15_000);

function positiveEnvMs(raw, fallback) {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Sleep that honours client aborts, so a queued request never outlives its caller. */
function waitForOverload(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new DOMException("Request aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Request aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function resetProviderUserAssignments(providerId = null) {
  if (providerId) providerUserAssignments.delete(providerId);
  else providerUserAssignments.clear();
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

export async function authorizeModelAccess(provider, model, accessTags) {
  const requestAccessTags = Array.isArray(accessTags) ? normalizeAccessTags(accessTags) : null;
  if (requestAccessTags === null || !model) return null;

  const providerId = resolveProviderId(provider);
  const settings = await getSettings();
  const requiredModelTags = getModelAccessTags(
    settings.modelAccessTags,
    `${providerId}/${model}`,
    `${provider}/${model}`,
    model,
  );
  return canAccessWithTags(requestAccessTags, requiredModelTags)
    ? null
    : { accessDenied: true, resource: "model" };
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const routingStarted = performance.now();
  const routingStartedAt = Date.now();
  if (Number.isFinite(options.deadlineMs) && options.deadlineMs <= Date.now()) throw new RoutingQueueTimeoutError(provider, 0, null, "deadline_exceeded");
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestAccessTags = Array.isArray(options?.accessTags) ? normalizeAccessTags(options.accessTags) : null;
  // Short correlation id, mirroring the `reqId:` field on the dispatch line and
  // the requestId persisted in usageHistory, so a routing decision can be tied
  // to the exact request that caused it. Empty when the caller omits it.
  const reqPrefix = typeof options?.requestId === "string" ? `[${options.requestId.slice(0, 8)}] ` : "";

  // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
  const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers. Model tags still
    // apply even though there is no account record to authorize.
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      if (options.strictConnectionId && options.strictConnectionId !== "noauth") return { pinnedUnavailable: true, error: "指定公共连接无效" };
      const measured = getMeasuredCapabilitiesForConnection(providerId, model, "noauth");
      if (options.requiredCapabilities?.size && [...options.requiredCapabilities].some((key) => measured[key] === false)) return { capabilityUnavailable: true, error: "公共连接不支持当前请求所需能力" };
      if (requestAccessTags !== null && model) {
        const settings = await getSettings();
        const requiredModelTags = getModelAccessTags(
          settings.modelAccessTags,
          `${providerId}/${model}`,
          `${provider}/${model}`,
          model,
        );
        if (!canAccessWithTags(requestAccessTags, requiredModelTags)) {
          log.warn("AUTH", `${reqPrefix}${provider}/${model} | denied by model access tags`);
          return { accessDenied: true, resource: "model" };
        }
      }

      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: false,
          connectionProxyUrl: "",
          connectionNoProxy: "",
        },
      };
    }

    const [connections, settings] = await Promise.all([
      getProviderConnections({ provider: providerId, isActive: true }), getSettings(),
    ]);
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `${reqPrefix}No credentials for ${provider}`);
      return null;
    }

    const requestedModel = providerId === "antigravity" ? stripThinkingSuffix(model) : model;
    const snapshot = providerId === "antigravity" && requestedModel
      ? await getModelSyncSnapshot(providerId) : null;
    const accountModels = snapshot?.accountModels;
    const families = accountModels ? connections.flatMap(({ id }) => accountModels[id] || []).filter((entry) => entry.antigravityVariants) : [];
    // Magpie sentID: a request level can retarget a known wire preset to a sibling.
    // With no override keep the named preset; never infer a family by trimming its ID.
    const explicitEffort = families.length ? getAntigravityEffort(model, options.body) : null;
    const namedFamily = families.find((entry) => entry.id === requestedModel)
      || ((explicitEffort || options.maxEffort) && families.find((entry) =>
        Object.values(entry.antigravityVariants.levels).includes(requestedModel)));
    const baseModel = namedFamily?.id || requestedModel;
    const hasFamily = !!namedFamily;
    const effort = hasFamily && baseModel !== requestedModel
      ? explicitEffort || Object.entries(namedFamily.antigravityVariants.levels).find(([, id]) => id === requestedModel)?.[0]
      : hasFamily ? getAntigravityEffort(model, options.body, settings.providerThinking?.[providerId]?.mode) : null;
    const selectedEffort = effort ? nearestAntigravityEffort(effort, new Set(families
      .filter((entry) => entry.id === baseModel)
      .flatMap((entry) => Object.keys(entry.antigravityVariants.levels))), options.maxEffort) : null;
    const variantByAccount = new Map();
    if (hasFamily) for (const { id } of connections) {
      const family = accountModels?.[id]?.find((entry) => entry.id === baseModel);
      const variant = selectAntigravityVariant(family?.antigravityVariants, selectedEffort, options.maxEffort);
      // An account may offer the base ID natively, with no discrete variants.
      if (variant || (family && !family.antigravityVariants && !effort && !options.maxEffort)) {
        variantByAccount.set(id, variant || family.id);
      }
    }

    if (requestAccessTags !== null && model) {
      const requiredModelTags = getModelAccessTags(
        settings.modelAccessTags,
        `${providerId}/${model}`,
        `${provider}/${model}`,
        ...connections.map((connection) => connection.providerSpecificData?.prefix ? `${connection.providerSpecificData.prefix}/${model}` : ""),
        model,
      );
      if (!canAccessWithTags(requestAccessTags, requiredModelTags)) {
        log.warn("AUTH", `${reqPrefix}${provider}/${model} | denied by model access tags`);
        return { accessDenied: true, resource: "model" };
      }
    }

    // Account tags do not participate in authorization or routing. Account
    // selection only excludes failed/locked connections; API-key tags above
    // remain the permission boundary for models.
    // A node counts as usable while it holds its tunnel open. That is the whole
    // reachability test now: Spring never dials the node, so a stored address
    // proves nothing about whether the node is actually there.
    const onlineMouses = new Map((await getMouses())
      .filter((mouse) => mouse.isOnline && !mouse.disabledAt && isTunnelConnected(mouse.id))
      .map((mouse) => [mouse.id, mouse]));
    const onlineMouseIds = new Set(onlineMouses.keys());

    // One instant for both the filter and the skip report, so the two can never
    // disagree about an account sitting exactly on a window boundary.
    const scheduleNow = new Date();
    const isOffSchedule = (connection) => !isScheduleActive(connection.schedule, scheduleNow, { onInvalid: true });

    const variantAllowed = (c, tags = settings.modelAccessTags) => {
      if (!hasFamily) return true;
      const variant = variantByAccount.get(c.id);
      if (!variant) return false;
      if (requestAccessTags === null) return true;
      const alias = PROVIDER_ID_TO_ALIAS[providerId];
      const prefix = c.providerSpecificData?.prefix;
      // Check both the logical model and the wire preset; a base ID must not
      // bypass access tags that already protect a legacy variant ID.
      return [requestedModel, baseModel, variant].every((id) => canAccessWithTags(requestAccessTags, getModelAccessTags(
        tags, `${providerId}/${id}`, `${alias}/${id}`, prefix && `${prefix}/${id}`, id,
      )));
    };
    const isEligible = (c) => {
      if (!variantAllowed(c)) return false;
      if (c.isActive === false || hasWorkBuddyRestriction(providerId, c)) return false;
      if (requiresWorkBuddyAuthorization(providerId, c)) return false;
      if (options.strictConnectionId && c.id !== options.strictConnectionId) return false;
      if (model && options.requiredCapabilities?.size) {
        const caps = getMeasuredCapabilitiesForConnection(providerId, model, c.id);
        if ([...options.requiredCapabilities].some((key) => caps[key] === false)) return false;
      }
      if (excludeSet.has(c.id)) return false;
      // A binding on a provider whose executor bypasses BaseExecutor.execute()
      // is inert: it would never be dispatched to the node, so treating it as
      // "node offline" would wrongly take the account out of rotation.
      if (c.mouseId && supportsMouseExecution(c.provider) && !onlineMouseIds.has(c.mouseId)) return false;
      if (isModelLockActive(c, model)) return false;
      // The account's own enable window. An account that never configured one is
      // always on, so this stays a no-op until someone opts in.
      if (!isScheduleActive(c.schedule, new Date(), { onInvalid: true })) return false;
      return true;
    };
    let availableConnections = connections.filter(isEligible);

    // Why an account was skipped used to be debug-only, which made routing
    // decisions invisible at the production default LOG_LEVEL=WARN: operators
    // could read "all N accounts locked" but not which account, or why. Emit one
    // always-visible line (routeLine bypasses the threshold) that keeps the
    // available count, every skip reason and the account id together. The window
    // travels with the reason so a closed account is not read as a broken one.
    const skippedAccounts = [
      ...connections.filter((c) => excludeSet.has(c.id)).map((c) => `${c.id?.slice(0, 8)}:excluded`),
      ...connections
        .filter((c) => c.mouseId && supportsMouseExecution(c.provider) && !onlineMouseIds.has(c.mouseId))
        .map((c) => `${c.id?.slice(0, 8)}:mouse-offline`),
      ...connections.filter((c) => isModelLockActive(c, model)).map((c) => {
        const until = getEarliestModelLockUntil(c);
        return `${c.id?.slice(0, 8)}:locked${model ? `(${model})` : ""}${until ? `→${until}` : ""}`;
      }),
      ...connections.filter(isOffSchedule).map((c) => `${c.id?.slice(0, 8)}:schedule-off(${describeSchedule(c.schedule)})`),
    ];
    log.routeLine(
      availableConnections.length > 0 ? "🟢" : "🔴",
      "🎯",
      `${reqPrefix}${provider} | available ${availableConnections.length}/${connections.length}${skippedAccounts.length ? ` · skipped ${skippedAccounts.join(" ")}` : ""}`,
    );

    if (availableConnections.length === 0) {
      if (hasFamily && variantByAccount.size === 0) {
        return { capabilityUnavailable: true, error: `${baseModel}：没有已同步账号支持请求的思考档位${effort ? ` ${effort}` : ""}` };
      }
      if (hasFamily && !connections.some((c) => variantAllowed(c))) return { accessDenied: true, resource: "model" };
      if (options.strictConnectionId) return { pinnedUnavailable: true, error: "指定账号当前不可用，不会回退到其他账号" };
      if (model && options.requiredCapabilities?.size && connections.every((c) => {
        const caps = getMeasuredCapabilitiesForConnection(providerId, model, c.id);
        return [...options.requiredCapabilities].some((key) => caps[key] === false);
      })) return { capabilityUnavailable: true, error: "没有账号支持当前请求所需的模型能力" };
      if (connections.every(c => requiresWorkBuddyAuthorization(providerId, c))) {
        return { reauthorizationRequired: true, error: "旧 CodeBuddy 凭据不能继续作为 WorkBuddy 使用，请按正确产品重新授权；受限账号须先等待上游解除限制。" };
      }
      // Find earliest lock expiry across all connections for retry timing
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${reqPrefix}${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      // "All accounts unavailable" reads as an outage, which is the wrong story
      // when the enable window is the only reason nothing is eligible.
      const everyAccountClosed = connections.every(isOffSchedule);
      log.warn("AUTH", everyAccountClosed
        ? `${reqPrefix}${provider} | all ${connections.length} accounts are outside their enable window (${describeSchedule(connections[0]?.schedule)})`
        : `${reqPrefix}${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    if (model) {
      const breaker = await getProviderModelBreaker(providerId, model, providerOverride);
      if (breaker.open) {
        const retryAt = new Date(Date.now() + (breaker.retryAfterMs || 60_000)).toISOString();
        log.warn("BREAKER", `${reqPrefix}${provider}/${model} | provider/model cooling down (${formatRetryAfter(retryAt)})`);
        return {
          allRateLimited: true,
          retryAfter: retryAt,
          retryAfterHuman: formatRetryAfter(retryAt),
          lastError: "Provider model is temporarily cooling down after repeated failures",
          lastErrorCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
          breakerOpen: true,
        };
      }

      // Model-level overload is a throttle, not an outage, so the request waits
      // it out inside the concurrency lease instead of being rejected on the
      // spot. That converts a large share of the former "rejected" bucket into
      // ordinary successes without adding pressure on the upstream.
      const throttle = await getModelOverloadThrottle(providerId, model, providerOverride);
      if (throttle.open) {
        const waitMs = Number(throttle.retryAfterMs) || 0;
        const budgetMs = Number(providerOverride.overloadWaitMs) > 0
          ? Number(providerOverride.overloadWaitMs)
          : DEFAULT_OVERLOAD_WAIT_MS;
        const retryAt = new Date(Date.now() + waitMs).toISOString();
        if (options.waitForCapacity !== false && waitMs > 0 && waitMs <= budgetMs) {
          log.routeLine("⏳", "🕒", `${reqPrefix}${provider}/${model} | upstream model busy · queued ${waitMs}ms, retrying after back-off`);
          try {
            const remaining = (options.deadlineMs ?? Infinity) - Date.now();
            if (remaining <= waitMs) {
              if (remaining > 0) await waitForOverload(remaining, options.signal);
              throw new RoutingQueueTimeoutError(provider, Date.now() - routingStartedAt, null, "deadline_exceeded");
            }
            await waitForOverload(waitMs, options.signal);
          } catch (error) {
            if (error?.code === "ROUTING_QUEUE_TIMEOUT") throw error;
            return { aborted: true };
          }
        } else {
          log.warn("THROTTLE", `${reqPrefix}${provider}/${model} | upstream model busy (${formatRetryAfter(retryAt)}) · ${options.waitForCapacity === false ? "trying fallback" : `exceeds the ${budgetMs}ms queue budget`}`);
          return {
            allRateLimited: true,
            retryAfter: retryAt,
            retryAfterHuman: formatRetryAfter(retryAt),
            lastError: "Upstream model is busy (overloaded)",
            lastErrorCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
            modelOverloaded: true,
          };
        }
      }
    }

    // Prefer verified-capable accounts over untested ones without removing the
    // latter from fallback. Existing account priority remains stable within tiers.
    if (model && options.requiredCapabilities?.size) {
      const score = (connection) => {
        const caps = getMeasuredCapabilitiesForConnection(providerId, model, connection.id);
        return [...options.requiredCapabilities].filter((key) => caps[key] === true).length;
      };
      availableConnections.sort((a, b) => score(b) - score(a));
    }

    // Account allocation belongs to the current provider/channel. A provider
    // without an explicit override always follows its connection priority.
    const strategy = providerOverride.fallbackStrategy || "fill-first";

    let connection;
    // Pinning may bypass routing order, but never account permissions.
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      } else if (connections.some((candidate) => candidate.id === preferredConnectionId)) {
        log.warn("AUTH", `${provider} | preferred account unavailable; using the routing strategy`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin" || strategy === "request-round-robin") {
      // Sticky assignments remain in memory; non-sticky rotation uses Redis.
      // No SQLite lastUsedAt write is needed on the request hot path.
      //
      // `request-round-robin` drops the caller identity on purpose: every
      // request advances the shared cursor so all accounts share the traffic,
      // instead of every API key pinning one account for the whole sticky TTL.
      const requesterId = strategy === "request-round-robin"
        ? null
        : (typeof options?.requesterId === "string" && options.requesterId ? options.requesterId : null);
      if (requesterId) {
        const state = providerUserAssignments.get(providerId) || { lastConnectionId: null, assignments: new Map() };
        const localAssignedId = state.assignments.get(requesterId);
        const redisAssignedId = await getStickyAssignment(providerId, requesterId);
        const assignedId = redisAssignedId || localAssignedId;
        connection = availableConnections.find((candidate) => candidate.id === assignedId);
        const outcome = connection ? "sticky-hit" : "rotated";

        if (!connection) {
          // Drop a stale sticky assignment before choosing a replacement. This
          // prevents repeated misses after a model lock and makes concurrent
          // retries converge on the newly selected account.
          if (assignedId) state.assignments.delete(requesterId);
          const lastIndex = availableConnections.findIndex((candidate) => candidate.id === state.lastConnectionId);
          connection = availableConnections[(lastIndex + 1 + availableConnections.length) % availableConnections.length];

          // Redis wins across workers. If another worker changed the mapping
          // while this request was selecting, use its current assignment when
          // it is still eligible instead of overwriting it blindly.
          const committedId = await claimStickyAssignment(
            providerId, requesterId, connection.id, redisAssignedId || null,
          );
          const committed = availableConnections.find((candidate) => candidate.id === committedId);
          if (committed) connection = committed;

          state.assignments.set(requesterId, connection.id);
          if (state.assignments.size > MAX_USER_ASSIGNMENTS_PER_PROVIDER) {
            state.assignments.delete(state.assignments.keys().next().value);
          }
        } else if (!redisAssignedId) {
          // Seed the shared assignment from the local fallback when Redis was
          // unavailable during the original request.
          await claimStickyAssignment(providerId, requesterId, connection.id, null);
        }
        state.lastConnectionId = connection.id;
        providerUserAssignments.set(providerId, state);
        const userLabel = requesterId === "local" ? "local" : log.maskKey(requesterId);
        log.routeLine(log.tagForSession(requesterId), "⚖️", `${provider} | user=${userLabel} | ${outcome} → ${connection.connectionName || connection.displayName || connection.name || connection.id.slice(0, 8)} | accounts=${availableConnections.length}`);
      } else {
        // Redis-backed cursor spreads anonymous callers across accounts without
        // writing lastUsedAt to SQLite on every request. Fall back to a local
        // cursor for development when Redis is unavailable.
        const redisCursor = await incrementHotCounter(`route-cursor:${providerId}`, 3600);
        const next = redisCursor ?? ((providerLocalCursors.get(providerId) || 0) + 1);
        providerLocalCursors.set(providerId, next);
        connection = availableConnections[(next - 1) % availableConnections.length];
        if (strategy === "request-round-robin") {
          log.routeLine(log.tagForSession(`rotate:${providerId}`), "⚖️", `${provider} | request-rotate #${next} → ${connection.connectionName || connection.displayName || connection.name || connection.id.slice(0, 8)} | accounts=${availableConnections.length}`);
        }
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    // Only chat callers that own the full response lifecycle request a lease.
    // Media/model-list callers must not allocate slots they cannot release.
    let lease = null;
    if (options.reserveSlot === true) {
      const providerConfiguredLimit = providerOverride.hardConcurrencyEnabled === false
        ? null
        : providerOverride.providerMaxConcurrentStreams
          ?? PROVIDERS[providerId]?.transport?.providerMaxConcurrentStreams;
      const accountStrategy = providerOverride.maxConcurrentStreams == null
        && Number.isFinite(PROVIDERS[providerId]?.transport?.maxConcurrentStreams)
        ? { ...providerOverride, maxConcurrentStreams: PROVIDERS[providerId].transport.maxConcurrentStreams }
        : providerOverride;
      const preferredIndex = availableConnections.findIndex((candidate) => candidate.id === connection.id);
      const candidates = [...availableConnections.slice(preferredIndex), ...availableConnections.slice(0, preferredIndex)];
      const toSlotCandidate = candidate => ({
        id: candidate.id, limit: getConnectionConcurrencyLimit(candidate, accountStrategy),
        ...(headerTimeoutState(candidate, model) ? { requireIdle: true } : {}),
      });
      const slotCandidates = candidates.map(toSlotCandidate);
      const providerLimit = providerConfiguredLimit != null && Number.isFinite(Number(providerConfiguredLimit))
        && Number(providerConfiguredLimit) > 0 ? Number(providerConfiguredLimit) : undefined;
      const refreshEligible = async () => {
        const [fresh, mouses] = await Promise.all([
          getProviderConnections({ provider: providerId, isActive: true }), getMouses(),
        ]);
        onlineMouseIds.clear();
        for (const mouse of mouses) {
          if (mouse.isOnline && !mouse.disabledAt && isTunnelConnected(mouse.id)) onlineMouseIds.add(mouse.id);
        }
        availableConnections = fresh.filter(isEligible);
        // Keep the original preference when it remains eligible.
        const preferred = availableConnections.findIndex(c => c.id === connection.id);
        if (preferred > 0) availableConnections = [...availableConnections.slice(preferred), ...availableConnections.slice(0, preferred)];
        return availableConnections.map(toSlotCandidate);
      };
      lease = await reserveConnectionSlot(slotCandidates, {
        providerId,
        ...(providerLimit !== undefined ? { providerLimit } : {}),
        weight: options.requestWeight ?? estimateRequestWeight(options.body, getRequestWeightLimit(slotCandidates, providerLimit)),
        queueTimeoutMs: providerOverride.queueTimeoutMs
          ?? PROVIDERS[providerId]?.transport?.queueTimeoutMs,
        maxQueueSize: providerOverride.maxQueueSize
          ?? PROVIDERS[providerId]?.transport?.maxQueueSize,
        signal: options.signal,
        deadlineMs: options.deadlineMs,
        // Slot admission may wait even when a model-overload throttle should not:
        // a sibling model on the same provider shares this pool but not the
        // per-model throttle.
        waitForCapacity: options.waitForSlot ?? options.waitForCapacity,
        refreshCandidates: refreshEligible,
        validateCandidate: async (id) => {
          const fresh = await getProviderConnectionById(id);
          if (!fresh || !isEligible(fresh)) return false;
          if (await authorizeModelAccess(provider, model, requestAccessTags)) return false;
          if (hasFamily && requestAccessTags !== null && !variantAllowed(fresh, (await getSettings()).modelAccessTags)) return false;
          const index = availableConnections.findIndex(c => c.id === id);
          if (index >= 0) availableConnections[index] = fresh;
          return index >= 0;
        },
      });
      connection = availableConnections.find((candidate) => candidate.id === lease.connectionId);
    }
    try {
      const usesMouse = Boolean(connection.mouseId) && supportsMouseExecution(connection.provider);
      const mouseExecution = usesMouse ? await getMouseExecutionDetails(connection.mouseId) : null;
      if (usesMouse && !mouseExecution) {
        await lease?.release();
        return null;
      }
      const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

      recordRoutingDuration(performance.now() - routingStarted);
      return {
        authType: connection.authType,
        apiKey: connection.apiKey,
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        idToken: connection.idToken,
        expiresAt: connection.expiresAt,
        expiresIn: connection.expiresIn,
        lastRefreshAt: connection.lastRefreshAt,
        // Carried through so shouldRefreshCredentials can see the cooldown written
        // by a previous permanent failure. This object is a field allow-list, so an
        // unlisted field is invisible to the refresh decision even though it is in
        // the stored row — the suppression silently never engaged (verified live).
        lastRefreshFailureAt: connection.lastRefreshFailureAt,
        lastRefreshFailureCode: connection.lastRefreshFailureCode,
        accountRestriction: connection.accountRestriction,
        projectId: connection.projectId,
        ...(hasFamily ? { antigravityVariant: variantByAccount.get(connection.id), antigravityEffort: selectedEffort } : {}),
        connectionName: connection.displayName || connection.name || connection.email || connection.id,
        copilotToken: connection.providerSpecificData?.copilotToken,
        mouseExecution,
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
        },
        connectionId: connection.id,
        // Used by clearAccountError to avoid an older in-flight success clearing
        // a lock written by a newer failure.
        _routingStartedAt: routingStartedAt,
        // Include current status for optimization check
        testStatus: connection.testStatus,
        lastError: connection.lastError,
        // Pass full connection for clearAccountError to read modelLock_* keys
        _connection: connection,
        providerStrategy: providerOverride,
        releaseRouteSlot: lease?.release || null,
        admission: lease ? { queueWaitMs: lease.queueWaitMs, weight: lease.weight } : null,
      };
    } catch (error) {
      await lease?.release();
      throw error;
    }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - Effective failure status (may differ from the SSE transport status)
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, upstreamError = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0, modelLevel: false };
  const isUpstream = upstreamError?.source === "http" || upstreamError?.source === "sse";
  const accountScoped = upstreamError?.origin === SSE_ERROR_ORIGINS.HEADER_TIMEOUT;
  const scanBound = upstreamError?.origin === SSE_ERROR_ORIGINS.FIRST_OUTPUT_TIMEOUT
    || upstreamError?.origin === SSE_ERROR_ORIGINS.SCAN_LIMIT;

  // Match structured upstream evidence only; message substrings are not business codes.
  // This is not an auth-refresh signal and does not change the upstream HTTP status.
  let verificationRejected = false;
  if (CODEBUDDY_VERIFICATION.providers.has(provider) && Number(status) === 400
    && upstreamError?.source === "http" && upstreamError.status === 400) {
    try {
      const code = JSON.parse(upstreamError.body)?.code;
      verificationRejected = code === CODEBUDDY_VERIFICATION.code || code === String(CODEBUDDY_VERIFICATION.code);
    } catch { /* Non-JSON errors retain the generic client-error policy. */ }
  }

  let decision = { shouldFallback: false, cooldownMs: 0, modelLevel: false };
  const applyFailure = (conn) => {
    if (isUpstream && (isWorkBuddyRestriction(provider, upstreamError.body) || isWorkBuddyRestriction(provider, upstreamError.diagnostics))) {
      const receivedAt = upstreamError.receivedAt || new Date().toISOString();
      decision = { shouldFallback: true, cooldownMs: 0, modelLevel: false, restricted: true };
      return { value: decision, update: {
        isActive: false,
        accountRestriction: conn?.accountRestriction || { code: WORKBUDDY_RESTRICTION.code, detectedAt: receivedAt },
        testStatus: "unavailable", testStatusUntil: null,
        lastError: String(upstreamError.message || errorText).slice(0, 2000),
        lastErrorAt: receivedAt, errorCode: 403,
        lastUpstreamError: String(upstreamError.message || errorText).slice(0, 2000),
        lastUpstreamAt: receivedAt, lastUpstreamStatus: upstreamError.status,
        lastUpstreamSource: upstreamError.source, lastUpstreamLayer: upstreamError.layer || "provider",
        lastUpstreamDiagnostics: upstreamError.diagnostics || null,
        lastUpstreamRaw: upstreamError.body == null ? null : String(upstreamError.body),
        healthRevision: (conn?.healthRevision || 0) + 1,
      } };
    }
    // Other requests already in flight cannot downgrade a persistent restriction
    // into a temporary model cooldown or restore the account's health.
    if (hasWorkBuddyRestriction(provider, conn)) {
      decision = { shouldFallback: true, cooldownMs: 0, modelLevel: false, restricted: true };
      return { value: decision };
    }
    const backoffLevel = conn?.backoffLevel || 0;
    const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
    // Devin's explicit quota-reset sentence is different from a transient 429.
    // Validate it locally (including late SSE failures) before allowing a longer
    // provider-specific cooldown; arbitrary resetsAtMs hints keep the shared cap.
    const devinResetAtMs = provider === DEVIN.provider && Number(status) === 429
      ? parseDevinQuotaReset(errorText) : null;
    // Exhausted weekly quota cannot recover before the upstream weekly reset, so
    // the shared 5-minute 429 backoff only re-probes a dead model. Lock the model
    // for a bounded hour instead; it stays model-scoped so free models (swe-2)
    // keep serving on the same account. The message arrives as HTTP 429 or as a
    // failed_precondition Connect trailer, so the status is not a reliable gate.
    const devinQuotaExhaustedMs = provider === DEVIN.provider && isDevinQuotaExhausted(errorText)
      ? DEVIN.weeklyQuotaCooldownMs : 0;
    // Qoder's queue and daily-count limits outlast their own retry hints, so
    // they get a bounded provider-specific cooldown ahead of the generic hint
    // and status rules. Structured business codes only; null for anything else.
    const qoderCooldown = isUpstream ? qoderLimitCooldown(classifyQoderLimit(provider, upstreamError.body), {
      retryAfterMs: upstreamError.retryAfterMs, backoffLevel,
      lockedUntilMs: Date.parse(conn?.[getModelLockKey(model)] || "") || 0,
    }) : null;

    let shouldFallback, cooldownMs, newBackoffLevel, modelLevel;
    let headerTimeoutUpdate;
    if (accountScoped) {
      shouldFallback = true;
      const now = Date.now();
      const previous = headerTimeoutState(conn, model, now);
      // Overlapping requests from one failed wave count as one recovery round,
      // not N consecutive retries. Only a failure after cooldown escalates it.
      const stillCooling = previous?.retryAt > now;
      const failures = Math.min((previous?.failures || 0) + (stillCooling ? 0 : 1),
        1 + Math.ceil(Math.log2(ACCOUNT_HEADER_TIMEOUT_MAX_COOLDOWN_MS / ACCOUNT_HEADER_TIMEOUT_COOLDOWN_MS)));
      cooldownMs = stillCooling ? previous.retryAt - now : Math.min(
        ACCOUNT_HEADER_TIMEOUT_MAX_COOLDOWN_MS, ACCOUNT_HEADER_TIMEOUT_COOLDOWN_MS * 2 ** (failures - 1),
      );
      headerTimeoutUpdate = { ...conn?.headerTimeouts,
        [model || "__all"]: { failures, lastFailureAt: now, retryAt: now + cooldownMs },
      };
    } else if (scanBound) {
      // Keep the existing bounded fallback policy without blaming the account.
      // A local scan limit is not proof that the upstream model is overloaded.
      shouldFallback = true;
      cooldownMs = 0;
    } else if (verificationRejected) {
      shouldFallback = true;
      cooldownMs = CODEBUDDY_VERIFICATION.cooldownMs;
    } else if (githubResetAtMs) {
      shouldFallback = true;
      cooldownMs = githubResetAtMs - Date.now();
      newBackoffLevel = 0;
    } else if (devinResetAtMs) {
      shouldFallback = true;
      cooldownMs = Math.min(devinResetAtMs - Date.now(), DEVIN.maxQuotaCooldownMs);
      newBackoffLevel = 0;
    } else if (devinQuotaExhaustedMs) {
      shouldFallback = true;
      cooldownMs = devinQuotaExhaustedMs;
      newBackoffLevel = 0;
    } else if (qoderCooldown) {
      shouldFallback = true;
      ({ cooldownMs, newBackoffLevel } = qoderCooldown);
    } else if (resetsAtMs && resetsAtMs > Date.now()) {
      shouldFallback = true;
      cooldownMs = Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
      newBackoffLevel = 0;
    } else if (Number.isFinite(upstreamError?.retryAfterMs) && upstreamError.retryAfterMs > 0) {
      shouldFallback = true;
      cooldownMs = Math.min(upstreamError.retryAfterMs, MAX_RATE_LIMIT_COOLDOWN_MS);
      newBackoffLevel = 0;
    } else {
      ({ shouldFallback, cooldownMs, newBackoffLevel, modelLevel } = checkFallbackError(status, errorText, backoffLevel));
    }
    // A model-level signal (upstream capacity/overload) is not this account's
    // fault, so it must not produce a modelLock and must not downgrade
    // testStatus — locking every account in turn on a 5-second upstream hiccup
    // is what starved the pool and turned the hiccup into a 60s outage.
    //
    // A transport failure is the same story one layer further out. `isUpstream`
    // is false exactly when we never received an HTTP answer at all (DNS, connect
    // timeout, socket reset, or a Mouse node that never picked the task up) and
    // chatCore synthesised a 502 for it. That is our host's or our node's fault,
    // never the account's — and charging it to the account locked the *entire
    // pool* inside a single rotation pass, so one host-wide network blip painted
    // every channel 「过载」at once.
    //
    // Either way the evidence is still persisted, because the channel panel has
    // to answer "upstream error, or a local policy block?".
    //
    // `transport` is kept separate from `modelLevel` on purpose: a model-level
    // signal means the model really is busy and may consume the bounded
    // fan-out budget, while a transport failure says nothing about the model.
    // Counting it as model-level would let two dead nodes in front of a healthy
    // account fail the request instead of rotating to that account.
    const transportFailure = !accountScoped && !isUpstream && Number(status) >= 500 && shouldFallback;
    const modelLevelSignal = modelLevel === true && !(cooldownMs > 0);
    decision = {
      shouldFallback,
      cooldownMs: transportFailure ? 0 : cooldownMs,
      modelLevel: modelLevelSignal,
      transport: transportFailure,
      ...(accountScoped ? { accountScoped: true } : {}),
    };
    if (!shouldFallback) {
      // A client-side 4xx need not trigger fallback or change account health,
      // but its upstream evidence still belongs in the failure analysis.
      return { value: decision, ...(isUpstream ? { update: {
        lastUpstreamError: String(upstreamError.message || errorText || "Provider error").slice(0, 2000),
        lastUpstreamStatus: upstreamError.status ?? status,
        lastUpstreamSource: upstreamError.source,
        lastUpstreamLayer: upstreamError.layer || "provider",
        lastUpstreamDiagnostics: upstreamError.diagnostics || null,
        lastUpstreamRaw: upstreamError.body == null ? null : String(upstreamError.body),
        lastUpstreamAt: upstreamError.receivedAt || new Date().toISOString(),
      } } : {}) };
    }

    const reason = typeof errorText === "string" ? errorText.slice(0, 100) : "Provider error";
    const evidence = isUpstream ? {
      lastUpstreamError: String(upstreamError.message || reason).slice(0, 2000),
      lastUpstreamStatus: upstreamError.status ?? status,
      lastUpstreamSource: upstreamError.source,
      lastUpstreamLayer: upstreamError.layer || "provider",
      lastUpstreamDiagnostics: upstreamError.diagnostics || null,
      lastUpstreamRaw: upstreamError.body == null ? null : String(upstreamError.body),
      lastUpstreamAt: upstreamError.receivedAt || new Date().toISOString(),
      lastError: String(upstreamError.message || reason).slice(0, 2000),
      // Cooldown responses use errorCode; retain HTTP 200 only as raw evidence.
      errorCode: normalizeErrorStatus(status),
      lastErrorAt: upstreamError.receivedAt || new Date().toISOString(),
    } : {
      gatewayError: reason,
      gatewayErrorCode: status,
      gatewayErrorAt: new Date().toISOString(),
      ...(accountScoped ? { lastError: reason, errorCode: normalizeErrorStatus(status), lastErrorAt: new Date().toISOString() } : {}),
    };

    // Model-level: record the evidence, keep the account's health untouched.
    // A transport failure gets the same treatment — we never heard from the
    // upstream, so there is no account fault to record.
    if (scanBound || modelLevelSignal || decision.transport) return { value: decision, update: evidence };

    const lockUpdate = buildModelLockUpdate(githubResetAtMs || verificationRejected ? null : model, cooldownMs);
    const lockKey = Object.keys(lockUpdate)[0];
    const oldExpiry = conn?.[lockKey];
    if (oldExpiry && new Date(oldExpiry).getTime() > new Date(lockUpdate[lockKey]).getTime()) {
      lockUpdate[lockKey] = oldExpiry;
    }

    return {
      value: { ...decision, lockKey, reason, status },
      update: {
        ...lockUpdate,
        testStatus: status === 429 || devinQuotaExhaustedMs ? "limited" : status >= 500 ? "degraded" : "unavailable",
        // The badge is derived from a cooldown, so it has to expire with it.
        // `testStatus` alone never did: the lock above ran out after 30s while
        // the account kept rendering 「过载」until some later request happened to
        // succeed on it, which on an idle channel is never.
        testStatusUntil: new Date(Date.now() + cooldownMs).toISOString(),
        backoffLevel: newBackoffLevel ?? backoffLevel,
        healthRevision: (conn?.healthRevision || 0) + 1,
        ...(headerTimeoutUpdate ? { headerTimeouts: headerTimeoutUpdate } : {}),
        ...evidence,
      },
    };
  };

  if (typeof updateProviderConnectionHealth === "function") {
    const result = await updateProviderConnectionHealth(connectionId, applyFailure);
    if (!result || !decision.shouldFallback) return decision;
    if (result.lockKey) {
      const connName = result.reason ? (result.connectionName || connectionId.slice(0, 8)) : connectionId.slice(0, 8);
      log.warn("AUTH", `${connName} locked ${result.lockKey} for ${Math.round(result.cooldownMs / 1000)}s [${status}]`);
    } else if (decision.transport) {
      log.routeLine("⚠️", "🔁", `${provider || "?"}/${model || "?"} | no HTTP answer from upstream (transport ${status}) · rotated ${connectionId.slice(0, 8)} without locking it`);
    } else if (decision.modelLevel) {
      log.routeLine("⚠️", "🔁", `${provider || "?"}/${model || "?"} | upstream ${status} is a model-level signal · rotated ${connectionId.slice(0, 8)} without locking it`);
    }
  } else {
    // Compatibility fallback for isolated test doubles and older route bundles.
    const connections = await getProviderConnections({ provider });
    const result = applyFailure(connections.find(c => c.id === connectionId));
    if (!result.update) return decision;
    await updateProviderConnection(connectionId, result.update);
    const lockedKey = Object.keys(result.update).find(k => k.startsWith("modelLock_"));
    if (lockedKey) log.warn("AUTH", `${connectionId.slice(0, 8)} locked ${lockedKey} for ${Math.round(decision.cooldownMs / 1000)}s [${status}]`);
  }

  const reason = typeof errorText === "string" ? errorText.slice(0, 100) : "Provider error";
  if (provider && status && reason) console.error(`❌ ${provider} [${status}]: ${reason}`);
  return decision;
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * - Never clears lastUpstream*: it is a retained evidence snapshot, matching
 *   gatewayError* (which is likewise never cleared). Live state says "可用",
 *   the snapshot still answers "what did the upstream last say?".
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const requestStartedAt = Number(currentConnection._routingStartedAt || 0);
  const clearFailure = (conn) => {
    if (hasWorkBuddyRestriction(conn.provider, conn)) return { value: null };
    const now = Date.now();
    const latestFailureAt = conn.lastErrorAt ? new Date(conn.lastErrorAt).getTime() : 0;
    const newerFailureInFlight = (requestStartedAt > 0 && latestFailureAt > requestStartedAt)
      || (currentConnection._connection && (conn.healthRevision || 0) > (currentConnection._connection.healthRevision || 0));
    const recoveryKey = model || "__all";
    const clearRecovery = !newerFailureInFlight && Boolean(conn.headerTimeouts?.[recoveryKey]);
    const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));
    // `lastUpstream*` is a retained evidence snapshot, not live state — it must
    // not keep this function awake, or every success would rewrite the row.
    if (!clearRecovery && !conn.testStatus && !conn.lastError && allLockKeys.length === 0) return { value: null };

    const keysToClear = allLockKeys.filter(k => {
      if (newerFailureInFlight) return conn[k] && new Date(conn[k]).getTime() <= now;
      if (model && (k === `modelLock_${model}` || k === "modelLock___all")) return true;
      return conn[k] && new Date(conn[k]).getTime() <= now;
    });
    // `limited` / `degraded` / `unavailable` are all cooldown-derived, so a
    // success on this account ends them even when the row carries no modelLock
    // key left to expire. Requiring a lock key here left rows that only ever
    // recorded a gateway failure (no lock was written) stuck on 「过载」forever.
    if (!clearRecovery && keysToClear.length === 0 && !["limited", "degraded", "unavailable"].includes(conn.testStatus) && !conn.lastError) return { value: null };

    const remainingActiveLocks = allLockKeys.filter(k => !keysToClear.includes(k) && conn[k] && new Date(conn[k]).getTime() > now);
    const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));
    if (clearRecovery) {
      clearObj.headerTimeouts = { ...conn.headerTimeouts };
      delete clearObj.headerTimeouts[recoveryKey];
    }
    if (remainingActiveLocks.length === 0) {
      Object.assign(clearObj, {
        testStatus: "active",
        testStatusUntil: null,
        lastError: null,
        errorCode: null,
        lastErrorAt: null,
        backoffLevel: 0,
        // Keep the lastUpstream* snapshot on purpose. It is evidence of what
        // the upstream last said, not live state. Once the status badge reads
        // "可用" the channel panel renders it as a grey history line
        // ("上次错误 ·", see upstreamErrorStale in ChannelManagement) instead of
        // a red live banner, so operators still see the last upstream failure
        // right after a recovery rather than an empty placeholder.
      });
    }
    return { value: true, update: clearObj };
  };

  if (typeof updateProviderConnectionHealth === "function") {
    await updateProviderConnectionHealth(connectionId, clearFailure);
    return;
  }
  const conn = (await getProviderConnectionById?.(connectionId)) || currentConnection._connection || currentConnection;
  const result = clearFailure(conn);
  if (result.update) await updateProviderConnection(connectionId, result.update);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // OpenAI-compatible clients normally use Authorization: Bearer <key>.
  // Accept the common provider SDK variants too, because the router key is an
  // ingress credential regardless of the client protocol.
  const authHeader = request.headers.get("Authorization");
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) return bearerMatch[1].trim();

  for (const header of ["x-api-key", "api-key", "x-goog-api-key"]) {
    const value = request.headers.get(header);
    if (value?.trim()) return value.trim();
  }

  // Gemini SDKs also support ?key=<key> / ?api_key=<key>. The URL value is
  // only used as an ingress key and is still validated before enforcement.
  try {
    const url = new URL(request.url);
    const queryKey = url.searchParams.get("key") || url.searchParams.get("api_key");
    if (queryKey?.trim()) return queryKey.trim();
  } catch {}

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}

export async function resolveApiKeyAccessTags(apiKey) {
  if (!apiKey) return [];
  const [key, settings] = await Promise.all([getApiKeyByValue(apiKey), getSettings()]);
  return normalizeAccessTags(settings.apiKeyAccessTags?.[key?.id]);
}

function quotaResponse(status) {
  const window = status.exceededWindow;
  const retryAfterSeconds = window?.resetAt
    ? Math.max(1, Math.ceil((new Date(window.resetAt).getTime() - Date.now()) / 1000))
    : 3600;

  return new Response(
    JSON.stringify({
      error: {
        message: `API key quota exceeded (${window?.label || "current window"}); resets at ${window?.resetAt || "the next successful-window roll"}`,
        type: "rate_limit_error",
        code: "api_key_quota_exceeded",
      },
    }),
    {
      status: HTTP_STATUS.RATE_LIMITED,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(retryAfterSeconds),
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

function rateLimitResponse(outcome, rules) {
  const retryAfterSeconds = Math.max(1, Math.ceil((outcome.retryAfterMs || 0) / 1000));
  const queued = outcome.reason === "queue_timeout";

  return new Response(
    JSON.stringify({
      error: {
        message: queued
          ? `API key request queue timed out after ${Math.round((outcome.waitedMs || 0) / 1000)}s; the ${rules.limit}/min request limit stayed saturated`
          : `API key request rate limit exceeded (${rules.limit} requests per minute, burst ${rules.burst})`,
        type: "rate_limit_error",
        code: "api_key_rate_limited",
      },
    }),
    {
      status: HTTP_STATUS.RATE_LIMITED,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(retryAfterSeconds),
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

// Request-rate gate: admit now, wait for the rolling minute to free a slot, or
// reject. Runs after the token quota so an already over-quota key is never also
// charged against the request rate.
async function enforceApiKeyRateLimit(apiKey, signal, model = null) {
  const [key, settings] = await Promise.all([getApiKeyByValue(apiKey), getSettings()]);
  const rules = resolveApiKeyRateLimit(key, settings.apiKeyRateLimitRules);
  const keyId = key?.id || apiKey;

  // Activity is recorded for ungoverned keys too, otherwise the live panel on
  // the credentials page stays blank for every key without an allowance — which
  // is most of them, and exactly the ones an operator wants to watch.
  if (!rules.enabled) {
    recordApiKeyActivity(keyId, { model });
    return null;
  }

  const outcome = await acquireApiKeyRateSlot({
    keyId,
    limit: rules.limit,
    burst: rules.burst,
    queueTimeoutMs: rules.queueTimeoutMs,
    signal,
  });
  // Only admitted requests are live traffic; a 429 is a rejected request and
  // must not be counted as work in progress.
  if (outcome.allowed) {
    recordApiKeyActivity(keyId, { model });
    return null;
  }

  // A caller that hung up while queued was not refused by the limit.
  if (outcome.reason === "aborted") return errorResponse(499, "Request aborted");

  return rateLimitResponse(outcome, rules);
}

// Tag only valid-key policy refusals, for routing telemetry and sampled usage.

function rejectApiKey(response, reason, request, apiKey, model, startedAt) {
  response.__smRejection = reason;
  if (request) void Promise.resolve()
    .then(() => recordApiKeyRejection(request, apiKey, { model, reason, startedAt }))
    .catch(() => {});
  return response;
}

/**
 * Validate an ingress key and enforce the instance-wide key quota when that key
 * has opted in. Returns a Response only when the request must be rejected.
 *
 * `meter: true` additionally charges the request against the key's per-minute
 * rate limit and feeds the live-activity panel on the credentials page — which
 * is why callers should pass `model`: it is what that panel attributes each key
 * to. Metadata endpoints (model listing, token counting) leave it off so they
 * never consume a caller's allowance.
 */
export async function authorizeApiKey(apiKey, { requireApiKey = false, meter = false, request = null, signal = request?.signal, model = null } = {}) {
  const startedAt = Date.now();
  if (!apiKey) return requireApiKey ? errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key") : null;

  // A supplied credential must always resolve to a configured key. Otherwise a
  // remote request could pass when enforcement is off and later be persisted as
  // an unidentifiable "external" caller.
  if (!(await isValidApiKey(apiKey))) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  const quota = await checkApiKeyQuota(apiKey);
  if (!quota.allowed) {
    return rejectApiKey(quotaResponse(quota.status), API_KEY_REJECTIONS.QUOTA, request, apiKey, model, startedAt);
  }

  if (meter) {
    const rateFailure = await enforceApiKeyRateLimit(apiKey, signal, model);
    if (rateFailure?.status === HTTP_STATUS.RATE_LIMITED) {
      return rejectApiKey(rateFailure, API_KEY_REJECTIONS.RATE_LIMIT, request, apiKey, model, startedAt);
    }
    if (rateFailure) return rateFailure;
  }

  return null;
}
