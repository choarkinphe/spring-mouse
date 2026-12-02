import { ANTIGRAVITY_REQUEST_REFUSAL } from "open-sse/shared/antigravityRequestRefusal.js";
import { randomUUID } from "node:crypto";
import { withRouteLease } from "../services/routeLease.js";
import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  authorizeApiKey,
  resolveApiKeyAccessTags,
} from "../services/auth.js";
import { API_KEY_REJECTIONS } from "@/shared/utils/usageError.js";
import { getComboMemberQuotaGate } from "@/lib/apiKeyQuota.js";
import { getSettings, getComboByName, getCombos } from "@/lib/localDb";
import { getModelInfo, getComboModelEntries } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { handleComboChat, handleFusionChat, memberEffortFor, detectRequiredCapabilities, getComboModelsForRequest, getUnsupportedComboRequestCapability, isComboModelActive } from "open-sse/services/combo.js";
import { LEVEL_TO_BUDGET } from "open-sse/translator/concerns/thinking.js";
import { classifyAutoRequest, normalizeAutoRoutingConfig, reorderByAutoLevel, ROTATING_STRATEGIES } from "open-sse/services/autoRouting.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS, REQUEST_OVERLOAD_BUDGET_MS, COMBO_RESOLUTION_LIMITS } from "open-sse/config/runtimeConfig.js";
import { SSE_ERROR_ORIGINS } from "open-sse/config/errorConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { detectFormat } from "open-sse/services/provider.js";
import { getResponsesStateError } from "open-sse/shared/responsesState.js";
import { getChatModelError } from "open-sse/shared/chatModel.js";
import { createComboCapabilityResolver } from "open-sse/services/comboCapabilities.js";
import { getComboStrategy, comboStrategyKey } from "open-sse/services/comboStrategy.js";
import { claimComboRotationCount } from "@/lib/redis/comboRotation.js";
import { runComboSearchLoop } from "../services/comboSearchLoop.js";
import { runGatewaySearch } from "../services/gatewaySearch.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { getRequestSourceMeta } from "@/shared/utils/requestSource";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { getTrafficRequestId } from "@/lib/networkTraffic.js";
import { clearProviderModelBreaker, recordProviderModelFailure } from "../services/providerBreaker.js";
import { REQUEST_LOGS_DIR } from "@/lib/requestLogPath.js";
import { refreshModelCapabilityOverrides } from "@/lib/modelCapabilityOverrides";
import { canAccessWithTags } from "@/shared/utils/accessTags";
import { isComboOnlyKey } from "@/shared/utils/comboOnlyRouting";
import { createRoutingTelemetrySession, attemptTerminalFromResult } from "../services/routingTelemetry.js";
import { createRoutingObserver } from "open-sse/utils/routingOutcome.js";
import { createModelRouting } from "@/shared/utils/modelRouting.js";
import { isClaudeMessagesRouteRequest, getClaudeMessagesComboError, getComboTargetError } from "@/shared/utils/claudeMessagesRoute.js";
import { resolveHarnessTarget, resolveLegacyClaudeMessagesRoute } from "@/shared/utils/harnessRoute.js";
import { isNonChatServiceProvider } from "@/shared/constants/providers";

function resolveComboRequestModels(comboModels, requiredCapabilities, capabilities, options) {
  const unsupported = getUnsupportedComboRequestCapability(requiredCapabilities, capabilities);
  if (unsupported) return { error: `Combo does not declare ${unsupported} input support` };

  const models = getComboModelsForRequest(comboModels, requiredCapabilities, capabilities, options);
  if (models.length === 0) return { error: "No active combo model can handle this request's declared inputs" };
  return { models };
}

const entryModelId = (entry) => typeof entry === "string" ? entry : entry?.model;

/**
 * 429 for a combo whose every remaining member has used its per-key quota.
 * Retry-After points at the earliest window roll among the exhausted members,
 * because that is when the first of them becomes routable again.
 */
function comboMemberQuotaResponse(comboName, exhausted) {
  const resets = exhausted
    .map((member) => member?.exceededWindow?.resetAt)
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite);
  const resetMs = resets.length ? Math.min(...resets) : null;
  const retryAfterSeconds = resetMs ? Math.max(1, Math.ceil((resetMs - Date.now()) / 1000)) : 3600;
  const resetAt = resetMs ? new Date(resetMs).toISOString() : null;
  return new Response(
    JSON.stringify({
      error: {
        message: `Every model in "${comboName}" has used its quota for this API key; resets at ${resetAt || "the next window roll"}`,
        type: "rate_limit_error",
        code: "combo_member_quota_exceeded",
        quota: {
          combo: comboName,
          resetAt,
          members: exhausted.map((member) => ({ id: member.id, window: member.exceededWindow?.id || null, resetAt: member.exceededWindow?.resetAt || null })),
        },
      },
    }),
    {
      status: HTTP_STATUS.RATE_LIMITED,
      headers: { "Content-Type": "application/json", "Retry-After": String(retryAfterSeconds), "Access-Control-Allow-Origin": "*" },
    },
  );
}

/**
 * Drop members whose per-key quota is spent, exactly like members outside their
 * schedule. Returns `{ entries }`, or `{ exhausted }` when the quota alone
 * emptied a combo that had members — the caller answers 429 then, not 400,
 * because the route is fine and only this key's allowance ran out.
 */
function applyMemberQuotaGate(entries, memberGate) {
  if (!Array.isArray(entries) || !entries.length || !memberGate) return { entries };
  const kept = [];
  const exhausted = [];
  for (const entry of entries) {
    const member = memberGate.exhaustedFor(entryModelId(entry));
    if (member) exhausted.push(member);
    else kept.push(entry);
  }
  if (!exhausted.length) return { entries };
  const skipped = [...new Set(exhausted.map((member) => member.id))];
  log.info("QUOTA", `Skipping quota-exhausted combo member(s): ${skipped.join(", ")}`);
  return kept.length ? { entries: kept, skipped } : { exhausted, skipped };
}

async function resolveComboRoutingModels(entries, requiredCapabilities, capabilities, comboPath, accessTags, searchBinding = null, memberGate = null) {
  const nodes = Array.isArray(entries) ? entries : [];
  const ids = nodes.map(entryModelId);
  const now = new Date();
  // Only load the graph when a capability check actually traverses a sub-combo.
  // A sub-combo whose capable members are all over quota must not count as
  // capable, so the quota gate joins the schedule and tag checks here.
  const options = (searchBinding || requiredCapabilities.size) && ids.some((id) => !id.includes("/")) ? {
    combos: await getCombos(),
    comboPath,
    isEntryAvailable: (entry) => isComboModelActive(entry, now)
      && canAccessWithTags(accessTags, entry?.accessTags)
      && !memberGate?.isExhausted(entryModelId(entry)),
    isComboAvailable: (combo) => canAccessWithTags(accessTags, combo.accessTags),
  } : undefined;
  const resolved = resolveComboRequestModels(nodes, requiredCapabilities, capabilities, options);
  if (resolved.error || !searchBinding) return resolved;
  const resolver = createComboCapabilityResolver(options);
  const models = resolved.models.filter((entry) => resolver.supports(entry, ["tools"], ["tools"]));
  return models.length ? { models } : { error: "No active tools-capable model can execute this combo's search binding" };
}

function withOriginalModelContext(clientRawRequest, originalModel) {
  if (!clientRawRequest || !originalModel) return clientRawRequest;
  const rawBody = clientRawRequest.body && typeof clientRawRequest.body === "object" ? clientRawRequest.body : {};
  return rawBody.model === originalModel
    ? clientRawRequest
    : { ...clientRawRequest, body: { ...rawBody, model: originalModel } };
}

async function applyAutoRouting({ body, entries, comboConfig, comboName, requiredCapabilities, request, apiKey, accessTags, overloadDeadline, log, clientRawRequest = null, autoRoutingDepth = 0, routing = null, comboPath = [] }) {
  const config = normalizeAutoRoutingConfig(comboConfig?.autoRouting);
  const classifierConfig = autoRoutingDepth >= 2 || config.classifierModel === comboName
    ? { ...config, classifierModel: "" }
    : config;
  const classification = await classifyAutoRequest({
    body,
    config: classifierConfig,
    requiredCapabilities,
    signal: request?.signal,
    log,
    callModel: (classifierBody, classifierModel, classifierSignal) => handleSingleModelChat(
      classifierBody,
      classifierModel,
      withOriginalModelContext(clientRawRequest, comboName),
      request,
      apiKey,
      accessTags,
      Math.min(overloadDeadline || Infinity, Date.now() + classifierConfig.classifierTimeoutMs),
      { internalRequest: true, clientSignal: classifierSignal, autoRoutingDepth: autoRoutingDepth + 1, routing, role: "classifier", routeKind: "combo", routed: true, comboPath: [...comboPath, comboName] },
    ),
  });
  const routed = reorderByAutoLevel(entries, classification.level, config.levelOrder);
  routing?.hint({ autoSource: classification.source, autoLevel: classification.level, autoConfidence: classification.confidence });
  log.info("AUTO", `Combo auto level=${classification.level} source=${classification.source} · first=${routed[0]?.model || routed[0] || "none"}`);
  return routed;
}


// Model-level overload retries are configured per provider strategy. The cap keeps a
// malformed or overly generous setting from turning one request into an unbounded
// fan-out across accounts.
const OVERLOAD_MAX_RETRIES_DEFAULT = 1;
const OVERLOAD_MAX_RETRIES_CAP = 10;
// Hint handed back to the client when we stop fanning out on a busy model. Short
// on purpose: the model throttle clears in seconds, so telling the caller to wait
// a minute (the old breaker wording) made every client back off far too long.
const MODEL_LEVEL_RETRY_HINT_MS = 5_000;

export function resolveOverloadMaxRetries(strategy = {}) {
  const raw = strategy?.overloadMaxRetries;
  if (raw == null || raw === "") return OVERLOAD_MAX_RETRIES_DEFAULT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return OVERLOAD_MAX_RETRIES_DEFAULT;
  return Math.min(parsed, OVERLOAD_MAX_RETRIES_CAP);
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  // The session is created at the external entry point, before parsing/auth or
  // bypass checks, so every client request has one stable routing id.
  const routing = createRoutingTelemetrySession({
    endpoint: clientRawRequest?.endpoint || (() => { try { return new URL(request.url).pathname; } catch { return null; } })(),
    trafficRequestId: getTrafficRequestId(request),
  });
  routing.open({ endpoint: clientRawRequest?.endpoint, trafficRequestId: getTrafficRequestId(request) });
  const finishEarly = (response, terminalReason) => {
    routing.setTerminalReason(terminalReason);
    routing.completeFromResponse(response, terminalReason);
    return response;
  };

  try {
    let body;
    try {
      body = await request.json();
    } catch {
      log.warn("CHAT", "Invalid JSON body");
      return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body"), "invalid_json");
    }

    // Build clientRawRequest for logging (if not provided).
    if (!clientRawRequest) {
      const url = new URL(request.url);
      const sourceMeta = getRequestSourceMeta(request);
      clientRawRequest = {
        endpoint: url.pathname,
        body,
        headers: Object.fromEntries(request.headers.entries()),
        ...sourceMeta,
      };
    }
    const modelStr = body?.model;
    routing.hint({
      originalModel: modelStr,
      endpoint: clientRawRequest?.endpoint,
      trafficRequestId: getTrafficRequestId(request),
      requestType: Array.isArray(body?.tools) && body.tools.length > 0 ? "tool" : "chat",
    });

    const authHeader = request.headers.get("Authorization");
    const apiKey = extractApiKey(request);
    if (authHeader && apiKey) log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
    else log.debug("AUTH", "No API key provided (local mode)");

    const settings = await getSettings();
    const authFailure = await authorizeApiKey(apiKey, {
      requireApiKey: settings.requireApiKey === true,
      meter: true,
      request,
      model: modelStr,
    });
    if (authFailure) {
      const reason = authFailure.__smRejection === API_KEY_REJECTIONS.RATE_LIMIT
        ? "api_key_rate_limit"
        : authFailure.__smRejection === API_KEY_REJECTIONS.QUOTA
          ? "quota_exceeded"
          : authFailure.status === 499 ? "client_abort" : "auth_rejected";
      return finishEarly(authFailure, reason);
    }
    const accessTags = await resolveApiKeyAccessTags(apiKey);

    if (!modelStr) {
      log.warn("CHAT", "Missing model");
      return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model"), "missing_model");
    }

    const stateError = getResponsesStateError(body, detectFormatByEndpoint(clientRawRequest?.endpoint || "", body) || detectFormat(body));
    if (stateError) return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, stateError), "unsupported_response_state");

    await refreshModelCapabilityOverrides().catch((error) => {
      log.warn("CAPABILITIES", `Failed to load synchronized model capabilities: ${error.message}`);
    });

    const userAgent = request?.headers?.get("user-agent") || "";
    const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
    if (bypassResponse) return finishEarly(bypassResponse.response || bypassResponse, "bypass");

    const requiredCapabilities = detectRequiredCapabilities(body);
    const overloadDeadline = Date.now() + REQUEST_OVERLOAD_BUDGET_MS;
    const originalModelStr = modelStr;
    let routedModelStr = modelStr;
    let defaultRouteKind = null;
    let defaultRouteError = null;

    // Which harness (if any) does this URL belong to? A harness is identified
    // by its dedicated URL prefix (/claude-code/v1/..., /codex/v1/...), which
    // the rewrite preserves, so one API key can serve every tool.
    const harness = resolveHarnessTarget(request.url, modelStr, settings);
    const legacyClaudeMessagesRoute = resolveLegacyClaudeMessagesRoute(settings);
    const isClaudeMessagesRoute = Boolean(legacyClaudeMessagesRoute)
      && isClaudeMessagesRouteRequest(request.url, modelStr);

    if (harness || isClaudeMessagesRoute) {
      // Existing aliases and combo names retain their explicit meaning: a
      // provider/model value or a combo name is the caller's stated intent and
      // must not be silently replaced by a mapping or the global default route.
      const originalCombo = await getComboByName(modelStr);
      const originalInfo = originalCombo ? null : await getModelInfo(modelStr);
      const hasExplicitRoute = Boolean(originalCombo)
        || originalInfo?.routeKind === "alias"
        || originalInfo?.routeKind === "combo";

      if (!hasExplicitRoute) {
        if (harness) {
          // A harness mapping is the operator's explicit per-tool intent, so it
          // takes precedence over the legacy global Claude Messages route.
          const target = harness.target;
          if (!target.includes("/")) {
            const targetCombo = await getComboByName(target);
            const activeModels = targetCombo?.models ? (await getComboModelEntries(target, accessTags)) : null;
            defaultRouteError = getComboTargetError(targetCombo, activeModels, `${harness.prefix} harness`);
          }
          if (!defaultRouteError) {
            routedModelStr = target;
            // The harness prefix is already visible in the recorded endpoint,
            // so it needs no extra telemetry field.
            defaultRouteKind = "harness";
          }
        } else if (legacyClaudeMessagesRoute) {
          const target = legacyClaudeMessagesRoute;
          if (!target.includes("/")) {
            const targetCombo = await getComboByName(target);
            const activeModels = targetCombo?.models ? (await getComboModelEntries(target, accessTags)) : null;
            defaultRouteError = getClaudeMessagesComboError(targetCombo, activeModels);
            if (!defaultRouteError) {
              routedModelStr = target;
              defaultRouteKind = "combo";
            }
          } else {
            routedModelStr = target;
            defaultRouteKind = "alias";
          }
        }
      }
    }

    if (defaultRouteError) {
      log.warn("CHAT", `${originalModelStr} | invalid Claude Messages route target: ${defaultRouteError}`);
      return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, defaultRouteError), "internal_error");
    }

    const comboEntries = await getComboModelEntries(routedModelStr, accessTags);

    // Combo-only keys must name an existing combo: a direct provider/model call
    // (or an alias to one) bypasses the member quotas, schedules and access tags
    // configured on the route. An operator-configured harness/legacy route
    // (defaultRouteKind) is allowed through even when its target is a
    // provider/model pair — that mapping IS the operator's route.
    if (!comboEntries && !defaultRouteKind && isComboOnlyKey(settings, accessTags)) {
      log.warn("AUTH", `${routedModelStr} | rejected: combo-only routing is enabled`);
      return finishEarly(
        errorResponse(HTTP_STATUS.FORBIDDEN, `Model "${routedModelStr}" is not an available combo; this API key may only call combos`),
        "access_denied",
      );
    }

    // Resolved once per client request and handed down to nested combos, so a
    // member is judged against one consistent quota snapshot for the whole route.
    const memberGate = await getComboMemberQuotaGate(apiKey);
    let response;

    // A harness mapping is the operator's per-tool intent, so when it resolves to
    // a combo the provenance must survive the combo branch instead of being
    // flattened to "combo" — otherwise a request through /claude-code/v1/... is
    // indistinguishable from a caller naming that combo directly. Any other way
    // of landing here (explicit combo name, legacy claudeMessagesRoute) leaves
    // defaultRouteKind null, and "combo" is then the honest answer.
    const comboRouteKind = defaultRouteKind === "harness" ? "harness" : "combo";

    if (comboEntries) {
      const combo = await getComboByName(routedModelStr);
      if (!canAccessWithTags(accessTags, combo?.accessTags)) {
        log.warn("AUTH", `${routedModelStr} | denied by combo access tags`);
        return finishEarly(errorResponse(HTTP_STATUS.FORBIDDEN, "This model is not available for this API key"), "access_denied");
      }
      const gated = applyMemberQuotaGate(comboEntries, memberGate);
      if (gated.exhausted) {
        log.warn("QUOTA", `${routedModelStr} | every member is over this key's quota`);
        routing.hint({ comboName: routedModelStr });
        return finishEarly(comboMemberQuotaResponse(routedModelStr, gated.exhausted), "quota_exceeded");
      }
      const resolved = await resolveComboRoutingModels(gated.entries, requiredCapabilities, combo?.capabilities, [routedModelStr], accessTags, combo?.search, memberGate);
      if (resolved.error) return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, resolved.error), "unsupported_capability");

      // Strategies are keyed by the combo's stable id. getComboStrategy also
      // reads the legacy name key, so an un-migrated settings row keeps working.
      const comboConfig = getComboStrategy(settings.comboStrategies, combo, routedModelStr);
      const comboStrategy = comboConfig.fallbackStrategy || "fallback";
      if (combo?.search && comboStrategy === "fusion") {
        return finishEarly(errorResponse(HTTP_STATUS.BAD_REQUEST, "Gateway search is not supported with fusion; choose fallback, round-robin or auto routing"), "unsupported_capability");
      }
      routing.hint({ strategy: comboStrategy, comboName: routedModelStr });
      const routedEntries = comboStrategy === "auto"
        ? await applyAutoRouting({ body, entries: resolved.models, comboConfig, comboName: routedModelStr, requiredCapabilities, request, apiKey, accessTags, overloadDeadline, log, clientRawRequest, routing })
        : resolved.models;
      const routedModels = routedEntries.map((entry) => typeof entry === "string" ? entry : entry.model);

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo \"${routedModelStr}\" with ${routedModels.length} compatible models (strategy: fusion)`);
        response = await handleFusionChat({
          body,
          models: routedModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, accessTags, overloadDeadline, {
              routing,
              role: isPanel ? "panel" : "judge",
              routeKind: comboRouteKind,
              routed: true,
              comboPath: [routedModelStr],
              maxEffort: memberEffortFor(resolved.models, m),
              memberGate,
            });
          },
          log,
          comboName: routedModelStr,
          judgeModel: comboConfig.judgeModel,
          tuning: comboConfig.fusionTuning,
        });
      } else {
        const comboStickyLimit = comboConfig.stickyRoundRobinLimit || 1;
        // Only a rotating combo needs a shared cursor; claiming one for every
        // combo request would add a Redis round trip that buys nothing.
        const rotationCount = ROTATING_STRATEGIES.has(comboStrategy)
          ? await claimComboRotationCount(comboStrategyKey(combo))
          : null;
        log.info("CHAT", `Combo \"${routedModelStr}\" with ${routedModels.length} compatible models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}${Number.isFinite(rotationCount) ? `, turn: ${rotationCount}` : ""})`);
        response = await handleComboChat({
          body,
          models: routedModels,
          handleSingleModel: (b, m, context) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, accessTags, overloadDeadline, { ...context, routing, role: "primary", routeKind: comboRouteKind, routed: true, search: combo?.search || null, memberGate }),
          log,
          comboName: routedModelStr,
          comboStrategy,
          comboStickyLimit,
          rotationCount,
          autoSwitch: comboConfig.autoSwitch !== false,
          memberEntries: resolved.models,
          pickModel: comboConfig.pick,
          deadlineMs: overloadDeadline,
          signal: request?.signal,
        });
      }
    } else {
      response = await handleSingleModelChat(body, routedModelStr, clientRawRequest, request, apiKey, accessTags, overloadDeadline, {
        routing,
        role: "primary",
        routeKind: defaultRouteKind || "direct",
        routed: Boolean(defaultRouteKind),
        memberGate,
      });
    }

    // Select only the response returned by the complete external route. A failed
    // account/model fallback is never allowed to settle the parent prematurely.
    routing.finalize(response);
    return response;
  } catch (error) {
    routing.complete({
      outcome: request?.signal?.aborted ? "cancelled" : "failed",
      terminalReason: request?.signal?.aborted ? "client_abort" : "internal_error",
    });
    throw error;
  }
}

/**
 * Handle single model chat request
 */
function combineEffortCeilings(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return LEVEL_TO_BUDGET[a] <= LEVEL_TO_BUDGET[b] ? a : b;
}

async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, accessTags = [], overloadDeadline = null, options = {}) {
  // A combo may bind a gateway search provider. The loop lives here — outside
  // the single-attempt transport and inside the combo's model routing — so each
  // search round still goes through account selection, token refresh and the
  // combo's own fallback budget. Nested combos resolve to this wrapper again,
  // carrying the binding down until a real provider/model leaf is reached.
  const searchBinding = options?.search || null;
  if (searchBinding && options.role === "primary") {
    const info = await getModelInfo(modelStr);
    if (info.provider) {
      const sourceFormat = (request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null) || detectFormat(body);
      return runComboSearchLoop({
        body,
        sourceFormat,
        search: searchBinding,
        signal: options.clientSignal || request?.signal,
        deadlineMs: overloadDeadline,
        runChat: (roundBody, { signal }) => handleSingleModelChatInner(roundBody, modelStr, clientRawRequest, request, apiKey, accessTags, overloadDeadline, { ...options, clientSignal: signal }),
        runSearch: ({ query, maxResults }, { signal }) => runGatewaySearch({
          provider: searchBinding.provider,
          query,
          maxResults,
          apiKey,
          accessTags,
          signal,
          deadlineMs: overloadDeadline,
          log,
        }),
      });
    }
  }
  return handleSingleModelChatInner(body, modelStr, clientRawRequest, request, apiKey, accessTags, overloadDeadline, options);
}

/**
 * Whether any fallback the combo still holds would run on a provider other
 * than `provider`. Skipping ahead without waiting for a concurrency slot only
 * helps when it reaches different capacity: members on the same provider share
 * one admission pool, so a full pool is just as full for them. Skipping there
 * silently downgraded every queued request to the last member of the chain —
 * the only one that waited (e.g. gpt-6.2-sol → gpt-6.1-terra → gpt-6-luna).
 * Unresolvable members count as different capacity, keeping the old behaviour.
 */
async function fallbackReachesOtherProvider(provider, fallbackModels, accessTags) {
  const pending = [...fallbackModels];
  const visited = new Set();
  while (pending.length) {
    const modelStr = pending.shift();
    if (typeof modelStr !== "string" || !modelStr || visited.has(modelStr)) continue;
    if (visited.size >= COMBO_RESOLUTION_LIMITS.maxVisits) return true;
    visited.add(modelStr);
    try {
      const info = await getModelInfo(modelStr);
      if (info?.provider) {
        if (info.provider !== provider) return true;
        continue;
      }
      const entries = await getComboModelEntries(modelStr, accessTags);
      if (!entries?.length) return true;
      for (const entry of entries) pending.push(typeof entry === "string" ? entry : entry?.model);
    } catch {
      return true;
    }
  }
  return false;
}

async function handleSingleModelChatInner(body, modelStr, clientRawRequest = null, request = null, apiKey = null, accessTags = [], overloadDeadline = null, { internalRequest = false, clientSignal = null, autoRoutingDepth = 0, routing = null, role = "primary", routeKind = null, routed = undefined, comboPath = [], hasFallback = false, fallbackModels = [], search = null, maxEffort = null, memberGate = null } = {}) {
  if (clientSignal?.aborted || request?.signal?.aborted) return errorResponse(499, "Request aborted");
  if (Number.isFinite(overloadDeadline) && Date.now() >= overloadDeadline) {
    return errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, "Request waiting budget exhausted before upstream dispatch");
  }
  if (comboPath.includes(modelStr)) {
    log.warn("COMBO", `Skipping cyclic route: ${[...comboPath, modelStr].join(" → ")}`);
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `Cyclic combo route skipped: ${modelStr}`);
  }
  if (!modelStr.includes("/") && comboPath.length >= COMBO_RESOLUTION_LIMITS.maxDepth) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Combo nesting depth exceeded");
  }
  const modelInfo = await getModelInfo(modelStr);
  const effectiveRouteKind = routeKind || modelInfo.routeKind;
  const effectiveRouted = typeof routed === "boolean" ? routed : modelInfo.routed;
  let provider = modelInfo.provider;
  const model = modelInfo.model;
  const chatModelError = getChatModelError(provider, model);
  if (chatModelError) {
    log.warn("CHAT", `${modelStr} | rejected image model on chat endpoint`);
    return errorResponse(HTTP_STATUS.BAD_REQUEST, chatModelError);
  }
  // Hard guard: a native non-chat service (e.g. JevAPI's /v1/systemone) must never
  // receive a chat request. Reject before account/transport resolution, otherwise
  // it would fall through to the OpenAI default transport.
  if (modelInfo.provider && isNonChatServiceProvider(modelInfo.provider)) {
    log.warn("CHAT", `${modelStr} | provider "${modelInfo.provider}" is a non-chat service — use its native endpoint`);
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `Model "${modelStr}" is not a chat model`);
  }
  const implicitClaudeFallback = typeof modelStr === "string"
    && !modelStr.includes("/")
    && /^claude-/i.test(modelStr)
    && modelInfo?.provider === "anthropic"
    && modelInfo.model === modelStr
    && !modelInfo.routeKind;
  const requestStartTime = Date.now();
  // One id for this client request, shared by the routing log lines, the usage
  // row, and every retry inside the loop below. chatCore used to mint its own id
  // that never reached a log line, so a specific failure could not be tied back
  // to the account/lock/breaker events it caused.
  const requestId = randomUUID();
  const reqPrefix = `[${requestId.slice(0, 8)}] `;
  const modelCallId = requestId;
  const attemptRole = role;

  // A request rejected before an upstream account is chosen used to leave no
  // trace in the database: usageHistory only ever saw requests that reached the
  // chat pipeline, so "why are so few requests getting through?" could only be
  // answered from the 200-line in-memory log buffer.
  //
  // The terminal status is now an explicit namespace so the two failure origins
  // can never be conflated again (they were both "rejected" before, which read as
  // "spring-mouse broke" even when the upstream was the one answering with 5xx):
  //   upstream:<code>   — the upstream answered with an error status
  //   blocked:<reason>  — spring-mouse's own routing policy stopped the request
  // Neither is counted against API-key quota (usageRepo only charges success/ok),
  // and the startedAt→completedAt span still shows how long a request queued.
  const saveOutcome = (status, error = null) => {
    if (!request || internalRequest) return;
    let endpoint = clientRawRequest?.endpoint || null;
    if (!endpoint) {
      try { endpoint = new URL(request.url).pathname; } catch { endpoint = null; }
    }
    const originalModel = clientRawRequest?.body?.model || body?.model || modelStr || null;
    const routingMetadata = createModelRouting({
      originalModel,
      provider: provider,
      model: model,
      routeKind: effectiveRouteKind,
      routed: effectiveRouted,
    });
    return saveRequestUsage({
      requestId,
      trafficRequestId: getTrafficRequestId(request),
      startedAt: new Date(requestStartTime).toISOString(),
      completedAt: new Date().toISOString(),
      provider: provider || null,
      model: model || null,
      originalModel: routingMetadata.originalModel,
      executedModel: routingMetadata.executedModel,
      routing: routingMetadata,
      connectionId: null,
      apiKey,
      endpoint,
      ...getRequestSourceMeta(request),
      tokens: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      status,
      error,
    }).catch(() => {});
  };

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboEntries = await getComboModelEntries(modelStr, accessTags);
    if (comboEntries) {
      const combo = await getComboByName(modelStr);
      if (!canAccessWithTags(accessTags, combo?.accessTags)) {
        log.warn("AUTH", `${modelStr} | denied by combo access tags`);
        return errorResponse(HTTP_STATUS.FORBIDDEN, "This model is not available for this API key");
      }
      const chatSettings = await getSettings();
      const requiredCapabilities = detectRequiredCapabilities(body);
      const effectiveSearch = internalRequest || role === "panel" || role === "classifier" ? null : search || combo?.search || null;
      const gated = applyMemberQuotaGate(comboEntries, memberGate);
      if (gated.exhausted) {
        log.warn("QUOTA", `${modelStr} | every member is over this key's quota`);
        // Only a reason, not a completion: as a member of an outer combo this 429
        // is a fallback signal, and the outer route may still succeed.
        routing?.setTerminalReason?.("quota_exceeded");
        return comboMemberQuotaResponse(modelStr, gated.exhausted);
      }
      const resolved = await resolveComboRoutingModels(gated.entries, requiredCapabilities, combo?.capabilities, [...comboPath, modelStr], accessTags, effectiveSearch, memberGate);
      if (resolved.error) {
        const response = errorResponse(HTTP_STATUS.BAD_REQUEST, resolved.error);
        routing?.complete({ outcome: "failed", terminalReason: "unsupported_capability" });
        return response;
      }

      const comboConfig = getComboStrategy(chatSettings.comboStrategies, combo, modelStr);
      const comboStrategy = comboConfig.fallbackStrategy || "fallback";
      if (effectiveSearch && comboStrategy === "fusion") {
        return errorResponse(HTTP_STATUS.BAD_REQUEST, "Gateway search is not supported with fusion; choose fallback, round-robin or auto routing");
      }
      const routedEntries = comboStrategy === "auto"
        ? await applyAutoRouting({ body, entries: resolved.models, comboConfig, comboName: modelStr, requiredCapabilities, request, apiKey, accessTags, overloadDeadline, log, clientRawRequest, autoRoutingDepth, routing, comboPath })
        : resolved.models;
      const routedModels = routedEntries.map((entry) => typeof entry === "string" ? entry : entry.model);

      // This nested combo is a member of an outer combo (or an alias that
      // resolves to one), so the provenance handed in by the caller is the
      // client-facing truth: a harness-mapped combo keeps "harness" all the way
      // down. Only a genuinely combo-named request falls back to "combo".
      const nestedRouteKind = routeKind === "harness" ? "harness" : "combo";

      if (comboStrategy === "fusion") {
        routing?.hint({ strategy: "fusion", comboName: modelStr });
        log.info("CHAT", `Combo "${modelStr}" with ${routedModels.length} compatible models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: routedModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, accessTags, overloadDeadline, {
              routing,
              role: isPanel ? "panel" : "judge",
              routeKind: nestedRouteKind,
              routed: true,
              internalRequest, clientSignal, autoRoutingDepth, hasFallback,
              comboPath: [...comboPath, modelStr],
              maxEffort: combineEffortCeilings(maxEffort, memberEffortFor(resolved.models, m)),
              memberGate,
            });
          },
          log,
          comboName: modelStr,
          judgeModel: comboConfig.judgeModel,
          tuning: comboConfig.fusionTuning,
        });
      }

      const comboStickyLimit = comboConfig.stickyRoundRobinLimit || 1;
      const rotationCount = ROTATING_STRATEGIES.has(comboStrategy)
        ? await claimComboRotationCount(comboStrategyKey(combo))
        : null;
      log.info("CHAT", `Combo "${modelStr}" with ${routedModels.length} compatible models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}${Number.isFinite(rotationCount) ? `, turn: ${rotationCount}` : ""})`);
      return handleComboChat({
        body,
        models: routedModels,
        handleSingleModel: (b, m, context) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, accessTags, overloadDeadline, { ...context, maxEffort: combineEffortCeilings(maxEffort, context.maxEffort), internalRequest, clientSignal, autoRoutingDepth, routing, role, routeKind: nestedRouteKind, routed: true, search: effectiveSearch, memberGate }),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        rotationCount,
        autoSwitch: comboConfig.autoSwitch !== false,
        memberEntries: resolved.models,
        pickModel: comboConfig.pick,
        comboPath,
        hasFallback,
        fallbackModels,
        deadlineMs: overloadDeadline,
        signal: clientSignal || request?.signal,
      });
    }

    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider: initialProvider } = modelInfo;
  const openAttempt = (credentials) => {
    const attempt = routing?.openAttempt({
      modelCallId, role: attemptRole, provider, model,
      connectionId: credentials?.connectionId, streamMode: body?.stream === false ? "nonstream" : "stream",
      internal: internalRequest,
    }) || { id: null, observer: null, complete() {}, bindResponse() {}, isSettled: () => true };
    // The session's observer exposes only the raw protocol callbacks (onHeaders/
    // onTerminal/...). The chatCore response paths drive the OTHER interface —
    // emitHeaders()/settle()/noteFirstToken()/recordTerminal() — which lives on
    // this fail-open wrapper. Passing the raw observer straight through made
    // `routingObserver.emitHeaders(...)` throw `is not a function` on the FIRST
    // streaming (and non-streaming, and SSE→JSON) response, before a single byte
    // reached the client: a 500 on every chat request. The wrapper also makes the
    // observer fail-open, which the raw object is not.
    if (attempt.observer) {
      attempt.observer = createRoutingObserver({ observer: attempt.observer, requestStartTime: routing?.startedAtMs ?? requestStartTime }) || attempt.observer;
    }
    return attempt;
  };
  const routingSettings = await getSettings();
  let overloadMaxRetries = hasFallback ? 0 : resolveOverloadMaxRetries(
    (routingSettings.providerStrategies || {})[provider],
  );

  const switchToImplicitClaudeFallback = () => {
    if (!implicitClaudeFallback || provider !== initialProvider) return false;
    provider = "claude";
    overloadMaxRetries = hasFallback ? 0 : resolveOverloadMaxRetries(
      (routingSettings.providerStrategies || {})[provider],
    );
    excludeConnectionIds.clear();
    modelLevelExcluded.clear();
    lastError = null;
    lastStatus = null;
    modelLevelFailures = 0;
    log.info("FALLBACK", `${modelStr} | no usable anthropic account · trying claude OAuth channel`);
    return true;
  };

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  // Subset of `excludeConnectionIds` holding accounts excluded ONLY because the
  // upstream model was busy. A model-level signal says nothing about the account,
  // so when the pool drains purely for that reason the exclusions can be lifted
  // and the pool retried, with `overloadMaxRetries` as the bound. Account-level
  // failures (bad key, per-account rate limit) are never in this set and stay
  // excluded.
  const modelLevelExcluded = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastRestrictionResponse = null;
  // Counts accounts that reported a *model-level* problem (the upstream model is
  // busy). Fanning out to the whole pool on such a signal multiplies the errors
  // we send at an upstream that is already saturated, so it is capped.
  let modelLevelFailures = 0;
  // Slot admission waits unless a fallback reaches a different provider's pool.
  // Resolved lazily — only once the pool is actually full — so the common path
  // pays no extra model lookups. Callers that do not report their fallbacks
  // (fusion panels, auto routing) keep the previous skip-ahead behaviour.
  let waitForSlot = !hasFallback;
  let slotFallbackChecked = !hasFallback || fallbackModels.length === 0;

  while (true) {
    if (clientSignal?.aborted || request?.signal?.aborted) return errorResponse(499, "Request aborted");
    let credentials;
    try {
      credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
        accessTags, requesterId: apiKey || "local", reserveSlot: true, body, signal: clientSignal || request?.signal, requestId,
        requiredCapabilities: search ? new Set([...detectRequiredCapabilities(body), "tools"]) : detectRequiredCapabilities(body),
        deadlineMs: overloadDeadline,
        maxEffort,
        waitForCapacity: !hasFallback,
        waitForSlot,
      });
    } catch (error) {
      if (clientSignal?.aborted || request?.signal?.aborted) return errorResponse(499, "Request aborted");
      if (error?.code !== "ROUTING_QUEUE_TIMEOUT") throw error;
      if (error.reason === "capacity_exhausted" && !slotFallbackChecked) {
        slotFallbackChecked = true;
        if (!await fallbackReachesOtherProvider(provider, fallbackModels, accessTags)) {
          waitForSlot = true;
          log.info("CONCURRENCY", `${reqPrefix}${provider}/${model} | pool full · fallbacks share ${provider} · queueing instead of downgrading`);
          continue;
        }
      }
      // Report what actually happened: how long this request waited, and how
      // long the caller should back off before trying again.
      const waitedMs = error.queueTimeoutMs ?? error.retryAfterMs;
      const reason = error.reason || "queue_timeout";
      if (reason === "deadline_exceeded") {
        saveOutcome("blocked:deadline_exceeded");
        return errorResponse(504, "Request waiting budget exhausted before upstream dispatch");
      }
      const retryAfterMs = error.retryAfterMs;
      const retryAfterHuman = `retry after ${Math.ceil(retryAfterMs / 1000)}s`;
      log.warn("CONCURRENCY", `${reqPrefix}${provider}/${model} | ${reason.replaceAll("_", " ")} after ${waitedMs}ms (${retryAfterHuman})`);
      saveOutcome(`blocked:${reason}`, `${provider}/${model} concurrency limit: ${reason.replaceAll("_", " ")} after ${waitedMs}ms`);
      return unavailableResponse(
        HTTP_STATUS.RATE_LIMITED,
        `${provider}/${model} is at the configured concurrency limit`,
        new Date(Date.now() + retryAfterMs).toISOString(),
        retryAfterHuman,
      );
    }

    if (credentials?.reauthorizationRequired) return lastRestrictionResponse || errorResponse(409, credentials.error);
    if (credentials?.capabilityUnavailable) return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, credentials.error);
    if (credentials?.aborted) return errorResponse(499, "Request aborted");

    // All accounts unavailable
    if (credentials?.accessDenied) {
      saveOutcome("blocked:access_denied");
      return errorResponse(HTTP_STATUS.FORBIDDEN, credentials.resource === "model" ? "Model is not available for this API key" : "No provider account is available for this API key");
    }

    // An unprefixed Claude Desktop model is inferred as Anthropic for API-key
    // compatibility. If that channel has no usable account, retry the same
    // model through the configured Claude OAuth channel before returning 404/503.
    if ((credentials == null || credentials.allRateLimited) && switchToImplicitClaudeFallback()) {
      continue;
    }

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        // Name the local policy that stopped the request. Without this the three
        // very different causes (long breaker, model throttle, locked accounts)
        // collapsed into one opaque bucket and looked like a spring-mouse fault.
        const blockedReason = credentials.breakerOpen
          ? "breaker_open"
          : credentials.modelOverloaded ? "model_overloaded" : "account_locked";
        log.warn("CHAT", `${reqPrefix}[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman}) · ${blockedReason}`);
        saveOutcome(`blocked:${blockedReason}`, `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `${reqPrefix}No active credentials for provider: ${provider}`);
        saveOutcome("blocked:no_account", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      // The pool drained, but if every exclusion came from a model-level signal
      // the accounts are still healthy — the MODEL is busy. Lift those
      // exclusions and keep going, bounded by overloadMaxRetries. Without this,
      // three overloads on a three-account channel ended the request as a 503
      // while the configured retry budget was never consulted (measured in
      // production: `No more accounts available` fired, `exceeded channel retry
      // budget` did not). A pool drained by account-level failures stays drained.
      if (modelLevelFailures <= overloadMaxRetries
        && modelLevelExcluded.size === excludeConnectionIds.size
        && modelLevelExcluded.size > 0) {
        log.warn("THROTTLE", `${provider}/${model} | pool drained by model-level signals (${modelLevelFailures}/${overloadMaxRetries}) · retrying accounts`);
        excludeConnectionIds.clear();
        // The refill starts a fresh pass, so the "which exclusions were
        // model-level" tracker must reset with it. Leaving it populated made the
        // size comparison fail on the next drain, so the pool was refilled only
        // once (measured: 3 accounts produced 6 attempts instead of the 9 the
        // budget allows).
        modelLevelExcluded.clear();
        continue;
      }
      // Every account was tried and each attempt failed upstream. Individual
      // attempts are already recorded per account, so the terminal row is
      // attributed to the upstream status it ended on rather than to local policy.
      log.warn("CHAT", `${reqPrefix}No more accounts available`, { provider });
      saveOutcome(lastStatus ? `upstream:${lastStatus}` : "blocked:accounts_exhausted", lastError || "All accounts unavailable");
      return lastRestrictionResponse || errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    if (clientSignal?.aborted || request?.signal?.aborted) {
      await credentials.releaseRouteSlot?.();
      return errorResponse(499, "Request aborted");
    }
    const attempt = openAttempt(credentials);
    const result = await withRouteLease(credentials.releaseRouteSlot, clientSignal || request?.signal, async () => {
      // Account selection shown in the unified "▶" line (acc:...)
      const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

      // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
      if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
        const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
        if (pid) {
          refreshedCredentials.projectId = pid;
          // Persist to DB in background so subsequent requests have it immediately
          updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
        }
      }

      // Use shared chatCore
      const chatSettings = await getSettings();
      const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
      if (Number.isFinite(overloadDeadline) && Date.now() >= overloadDeadline) {
        return {
          success: false, status: 504, blockedReason: "deadline_exceeded", error: "Request waiting budget exhausted before upstream dispatch",
          response: errorResponse(504, "Request waiting budget exhausted before upstream dispatch"),
        };
      }
      return await handleChatCore({
        body: { ...body, model: `${provider}/${model}` },
        modelInfo: { provider, model, routeKind: effectiveRouteKind, routed: effectiveRouted },
        maxEffort,
        credentials: refreshedCredentials,
        log,
        clientRawRequest,
        requestId,
        ingressStartedAt: routing?.startedAtMs ?? requestStartTime,
        admission: credentials.admission,
        routingObserver: attempt.observer,
        // Propagate client disconnects all the way to the upstream executor.
        // Without this, a channel that never responds can retain fetches after
        // the caller has gone away and exhaust the process under concurrency.
        clientSignal: clientSignal || request?.signal,
        connectionId: credentials.connectionId,
        userAgent,
        apiKey,
        ccFilterNaming: !!chatSettings.ccFilterNaming,
        rtkEnabled: !!chatSettings.rtkEnabled,
        headroomEnabled: !!chatSettings.headroomEnabled,
        headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
        headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
        cavemanEnabled: !!chatSettings.cavemanEnabled,
        cavemanLevel: chatSettings.cavemanLevel || "full",
        ponytailEnabled: !!chatSettings.ponytailEnabled,
        ponytailLevel: chatSettings.ponytailLevel || "full",
        pxpipeEnabled: !!chatSettings.pxpipeEnabled,
        pxpipeMinChars: chatSettings.pxpipeMinChars,
        pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
        // Lazily warms the in-process module on first use; null when not installed (fail-open)
        pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
        onPxpipeEvent: appendPxpipeEvent,
        providerThinking,
        requestLogFileDumpsEnabled: chatSettings.enableRequestLogFileDumps === true,
        requestLogsDir: REQUEST_LOGS_DIR,
        // Request details back the console’s bounded 100-record drawer, so keep
        // capturing them independently of the optional verbose file-dump toggle.
        observabilityEnabled: !internalRequest,
        observabilityMaxJsonChars: Math.max(1024, Number(chatSettings.observabilityMaxJsonSize || 128) * 1024),
        internalRequest,
        // Detect source format by endpoint + body
        sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
        // Shared across every model this request tries, so a combo whose members
        // all reach the same saturated upstream cannot multiply the retry budget.
        overloadDeadline,
        hasFallback,
        onCredentialsRefreshed: async (newCreds) => {
          await updateProviderCredentials(credentials.connectionId, {
            ...newCreds,
            existingProviderSpecificData: credentials.providerSpecificData,
            testStatus: "active"
          });
        },
        // The response has already started: record the upstream failure, but
        // never retry the request after content or a tool call reached the client.
        onStreamUpstreamError: async ({ status, upstreamError }) => {
          await markAccountUnavailable(credentials.connectionId, status, upstreamError.message, provider, model, null, upstreamError);
        },
        onRequestSuccess: async () => {
          await Promise.all([
            clearAccountError(credentials.connectionId, credentials, model),
            clearProviderModelBreaker(provider, model),
          ]);
        },
      });

    });
    attempt.bindResponse(result.response);
    if (result.success) {
      // A streaming result is a LAZY body: nothing has been read yet, so its
      // ttft/duration/usage do not exist and `attemptTerminalFromResult` would
      // latch durationMs=0, ttftMs=0 and null tokens — permanently, because the
      // session's complete() is first-wins. The stream pipeline settles the
      // attempt itself, once the stream actually terminates and it has the real
      // numbers (open-sse/utils/stream.js settleObserver). Non-streaming results
      // are already fully read, so they settle here as before.
      if (!result.streaming) attempt.complete(attemptTerminalFromResult(result));
      return result.response;
    }
    if (request?.signal?.aborted || result.status === 499) {
      attempt.complete({ outcome: "cancelled", terminalReason: "client_abort", upstreamStatus: 499 });
      return errorResponse(499, "Request aborted");
    }

    if (result.blockedReason === "deadline_exceeded") {
      attempt.complete({ outcome: "failed", terminalReason: "deadline_exceeded" });
      saveOutcome("blocked:deadline_exceeded");
      return result.response;
    }

    if (result.blockedReason === ANTIGRAVITY_REQUEST_REFUSAL) {
      attempt.complete({ outcome: "failed", terminalReason: ANTIGRAVITY_REQUEST_REFUSAL, upstreamStatus: result.upstreamError.status });
      return result.response;
    }

    // Mark account unavailable (auto-calculates cooldown with exponential backoff, or precise resetsAtMs)
    const { shouldFallback, modelLevel, transport, accountScoped, restricted } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs, result.upstreamError);

    if (shouldFallback) {
      const scanBound = result.upstreamError?.origin === SSE_ERROR_ORIGINS.FIRST_OUTPUT_TIMEOUT
        || result.upstreamError?.origin === SSE_ERROR_ORIGINS.SCAN_LIMIT;
      const scanReason = result.upstreamError?.origin === SSE_ERROR_ORIGINS.SCAN_LIMIT
        ? "sse_scan_limit" : "first_output_timeout";
      // Model-level failures (upstream busy) are accounted separately: they must
      // not trip the long provider outage breaker, which is reserved for an
      // upstream that is actually broken rather than merely saturated.
      //
      // A transport failure — we never received an HTTP answer at all (our own
      // network, or a node that never picked the task up) — borrows that same
      // short, model-scoped throttle for the same reason: it is not the
      // account's fault, so it must neither quarantine accounts nor open the
      // long breaker. It deliberately does NOT increment modelLevelFailures,
      // because it says nothing about the model and must not consume the
      // bounded fan-out budget: two dead nodes in front of a healthy account
      // must still rotate to that account.
      //
      // Only upstream-side signals may open a breaker. An account-level failure
      // (bad key, unpaid plan, per-account rate limit) is this account's problem,
      // not the upstream's: recording it here opened the breaker after three
      // accounts *within a single rotation*, which aborted the loop before the
      // healthy accounts further down the list were ever tried — and then cooled
      // the whole channel down for later requests too. The account is already
      // locked for its own cooldown by markAccountUnavailable, so the next account
      // is the correct next step, never the whole channel.
      //
      //   throttled    → model busy / our transport died → short, model-scoped throttle
      //   upstream 5xx → the upstream itself answered with a server error → long breaker
      //   anything else (4xx) → account-scoped → no breaker at all, just rotate
      const throttled = scanBound || modelLevel || transport;
      const upstreamOutage = !throttled && Number(result.status) >= 500;
      if (!accountScoped && (throttled || upstreamOutage)) {
        const breaker = await recordProviderModelFailure(provider, model, credentials.providerStrategy, { modelLevel: throttled });
        if (breaker.open) {
          const retryAfterMs = breaker.retryAfterMs || 60_000;
          const retryAt = new Date(Date.now() + retryAfterMs).toISOString();
          const human = `retry after ${Math.max(1, Math.round(retryAfterMs / 1000))}s`;
          // usageHistory.status is the operator- and dashboard-facing record of WHY a
          // request stopped, and these two lines are its only writer on this path.
          // Routing telemetry (attempt.complete) records the same event into a
          // DIFFERENT table and is not a substitute: dropping these left the failure
          // invisible in the usage views while the request still 503'd.
          log.warn(throttled ? "THROTTLE" : "BREAKER", `${provider}/${model} | ${scanBound ? "SSE scan-bound throttle" : transport ? "transport throttle" : modelLevel ? "model overload throttle" : "opened provider/model breaker"} (${result.status})`);
          saveOutcome(scanBound ? `blocked:${scanReason}` : transport ? "blocked:transport" : modelLevel ? "blocked:model_overloaded" : "blocked:breaker_open", result.error);
          attempt.complete({ outcome: "failed", terminalReason: scanBound ? scanReason : transport ? "transport_error" : modelLevel ? "model_overloaded" : "breaker_open", upstreamStatus: result.status, fallbackReason: scanBound ? "model_fallback" : "account_fallback" });
          return unavailableResponse(result.status || HTTP_STATUS.SERVICE_UNAVAILABLE,
            result.error || "Provider model is temporarily unavailable", retryAt, human);
        }
      }

      if (scanBound) {
        log.warn("TIMEOUT", `${provider}/${model} | ${scanReason} · no upstream overload error observed · not rotating accounts, returning to model routing`);
        saveOutcome(`upstream:${result.status || HTTP_STATUS.SERVICE_UNAVAILABLE}`, result.error);
        attempt.complete({ outcome: "failed", terminalReason: scanReason, upstreamStatus: result.status, fallbackReason: "model_fallback" });
        return result.response;
      }

      // A model-level SSE overload means the upstream MODEL is saturated, not this
      // account: every account in the pool reaches the same busy model, so rotating
      // accounts re-runs the executor's whole retry budget against the same
      // saturation — measured at 4 accounts x 90s = 6 minutes for one request, all
      // of it certain to fail. `sse_overload` is set only once the executor has
      // already spent that budget on this model, so hand the failure straight back
      // and let the combo try the next model: that is the only rotation which can
      // actually change the outcome. Account-level failures still rotate as before.
      if (result.upstreamError?.origin === SSE_ERROR_ORIGINS.OVERLOAD) {
        log.warn("THROTTLE", `${provider}/${model} | upstream SSE overload confirmed · executor stopped retrying · not rotating accounts (same upstream model)`);
        saveOutcome(`upstream:${result.status || HTTP_STATUS.SERVICE_UNAVAILABLE}`, result.error);
        attempt.complete({ outcome: "failed", terminalReason: "model_overloaded", upstreamStatus: result.status, fallbackReason: "model_fallback" });
        return result.response;
      }

      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      attempt.complete({ outcome: "failed", terminalReason: accountScoped ? "header_timeout" : "account_fallback", upstreamStatus: result.status, fallbackReason: "account_fallback" });
      excludeConnectionIds.add(credentials.connectionId);
      if (modelLevel) modelLevelExcluded.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastRestrictionResponse = restricted ? result.response : null;

      if (modelLevel) {
        modelLevelFailures += 1;
        if (modelLevelFailures > overloadMaxRetries) {
          log.warn("THROTTLE", `${provider}/${model} | ${modelLevelFailures} model-level failures exceeded channel retry budget ${overloadMaxRetries}`);
          const retryAt = new Date(Date.now() + MODEL_LEVEL_RETRY_HINT_MS).toISOString();
          saveOutcome(`upstream:${result.status || HTTP_STATUS.SERVICE_UNAVAILABLE}`, result.error);
          attempt.complete({ outcome: "failed", terminalReason: "model_overloaded", upstreamStatus: result.status, fallbackReason: "model_fallback" });
          return unavailableResponse(result.status || HTTP_STATUS.SERVICE_UNAVAILABLE,
            result.error || "Upstream model is busy",
            retryAt, `retry after ${Math.round(MODEL_LEVEL_RETRY_HINT_MS / 1000)}s`);
        }
      }
      continue;
    }

    attempt.complete(attemptTerminalFromResult(result, { fallbackReason: "upstream_http_error" }));
    return result.response;
  }
}
