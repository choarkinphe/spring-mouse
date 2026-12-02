import { ANTIGRAVITY_REQUEST_REFUSAL, isAntigravityRequestRefusal } from "../shared/antigravityRequestRefusal.js";
import { antigravityThinkingConfig } from "../services/antigravityModels.js";
import { randomUUID } from "node:crypto";
import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { applyThinking, extractThinking, stripThinkingSuffix, capThinking, capThinkingModel, stripThinkingFields } from "../translator/concerns/thinkingUnified.js";
import { LEVEL_TO_BUDGET } from "../translator/concerns/thinking.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail, saveRequestUsage } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { createClaudeFirstArrival } from "../utils/claudeFirstArrival.js";
import { wholeReplyAsStream } from "./chatCore/wholeReplyStream.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { buildOpenCodeGoHeaders } from "../utils/opencodeGoHeaders.js";
import { createModelRouting } from "@/shared/utils/modelRouting.js";
import { createCompactionDiagnostics } from "../utils/compactionDiagnostics.js";
import { hasWorkBuddyRestriction, isWorkBuddyRestriction, workBuddyRestrictionResponse } from "../shared/workbuddyRestriction.js";
import { getResponsesStateError } from "../shared/responsesState.js";
import { getChatModelError } from "../shared/chatModel.js";

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/**
 * Remove translator-internal continuity fields from the outbound upstream
 * body. The Responses→Chat request translator stashes reasoning
 * `encrypted_content` on assistant messages so a later openai→responses
 * round-trip can restore the store=false continuity blob; that stash must
 * never reach an upstream provider. Chat-native proxies reject the unknown
 * assistant-message field and answer every turn with a literal "400" body
 * (observed with multi-turn Codex sessions via OpenAI-compatible nodes).
 */
export function stripContinuityFields(body) {
  if (!body || !Array.isArray(body.messages)) return body;
  for (const msg of body.messages) {
    if (msg && typeof msg === "object") {
      delete msg.encrypted_content;
      delete msg.reasoning_encrypted_content;
    }
  }
  return body;
}

export async function handleChatCore({ body, modelInfo, credentials, log, onCredentialsRefreshed, onRequestSuccess, onStreamUpstreamError, onDisconnect, onRequestFinished, routingObserver = null, clientRawRequest, clientSignal, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, maxEffort = null, requestLogFileDumpsEnabled, requestLogsDir, observabilityEnabled = true, observabilityMaxJsonChars = 128 * 1024, requestId: incomingRequestId = null, overloadDeadline = null, hasFallback = false, ingressStartedAt = null, admission = null, internalRequest = false, capabilityProbe = false, onProbeDispatch = null }) {
  const { provider, model } = modelInfo;
  const chatModelError = getChatModelError(provider, model);
  if (chatModelError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, chatModelError);
  const stateError = getResponsesStateError(body, sourceFormatOverride);
  if (stateError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, stateError);
  if (hasWorkBuddyRestriction(provider, credentials)) {
    const message = "WorkBuddy account is restricted; submit feedback and manually recover only after the restriction is lifted";
    return { ...createErrorResult(HTTP_STATUS.FORBIDDEN, message), response: workBuddyRestrictionResponse(message) };
  }
  const coreStartedAt = Date.now();
  const requestStartTime = Number.isFinite(ingressStartedAt) && ingressStartedAt > 0 ? Math.min(ingressStartedAt, coreStartedAt) : coreStartedAt;
  // Reuse the caller's id so the request line, the usage row and the routing
  // WARN lines emitted upstream all share one identifier. Callers that do not
  // supply one (open-sse consumers, tests) keep the previous behaviour.
  const requestId = incomingRequestId || randomUUID();
  const originalModel = clientRawRequest?.body?.model || body?.model || null;
  const routing = createModelRouting({ originalModel, provider, model, routeKind: modelInfo.routeKind, routed: modelInfo.routed });
  if (Number.isFinite(ingressStartedAt) && ingressStartedAt > 0) {
    routing.timing = {
      scope: "request",
      preDispatchMs: coreStartedAt - requestStartTime,
      queueWaitMs: admission?.queueWaitMs ?? null,
      weight: admission?.weight ?? null,
    };
  }
  const trafficRequestId = clientRawRequest?.headers?.["x-sm-traffic-request-id"] || clientRawRequest?.headers?.["X-Sm-Traffic-Request-Id"] || null;
  const startedAt = new Date(requestStartTime).toISOString();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  // The node that serves this attempt is fixed when the account is selected, so
  // it is already known here — before dispatch. It is carried into the request
  // detail, the ▶ route line and the console drawer so an operator can tell
  // which node ran the work; a request that fails over across accounts keeps one
  // record per attempt, each naming the node it actually used. `mouseExecution`
  // itself (the executor's contract) is untouched.
  const mouseRecord = credentials?.mouseExecution?.mouseId
    ? { id: credentials.mouseExecution.mouseId, name: credentials.mouseExecution.name || null }
    : null;

  const sourceFormat = sourceFormatOverride || detectFormat(body);
  const saveFailedUsage = (status, errorStatus = null, error = null) => internalRequest ? Promise.resolve() : saveRequestUsage({
    requestId,
    trafficRequestId,
    startedAt,
    provider,
    model,
    connectionId,
    originalModel: routing.originalModel,
    executedModel: routing.executedModel,
    routing,
    apiKey,
    endpoint: clientRawRequest?.endpoint || null,
    sourceIp: clientRawRequest?.sourceIp || null,
    appName: clientRawRequest?.appName || null,
    userAgent: clientRawRequest?.userAgent || null,
    sourceUrl: clientRawRequest?.sourceUrl || null,
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    status: errorStatus && status === "upstream" ? `upstream:${errorStatus}` : status,
    error,
  }).catch(() => {});

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = capabilityProbe ? null : handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // A newly discovered model does not establish non-default protocol support.
  // Providers may explicitly constrain undeclared model protocols (Go is chat-only).
  const supportedFormats = modelSupportedFormats || PROVIDERS[provider]?.unknownModelFormats;
  const useTransport = (!supportedFormats || supportedFormats.includes(sourceFormat)) ? runtimeTransport : null;
  const targetFormat = modelTargetFormat || useTransport?.format || getTargetFormat(provider, credentials);
  if (credentials) credentials.runtimeTransport = useTransport || null;
  const compactionDiag = createCompactionDiagnostics({
    headers: clientRawRequest?.headers, body, endpoint: clientRawRequest?.endpoint,
    requestId, trafficRequestId, connectionId, provider, model, sourceFormat, targetFormat, log, reqTag,
  });
  const stripList = getModelStrip(alias, model);
  const resolvedUpstreamModel = provider === "antigravity" && credentials?.antigravityVariant
    ? credentials.antigravityVariant
    : getModelUpstreamId(alias, model);
  const upstreamModel = maxEffort ? capThinkingModel(resolvedUpstreamModel, maxEffort) : resolvedUpstreamModel;
  if (credentials) credentials.maxThinkingEffort = maxEffort;

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  if (maxEffort) body = capThinking(body, maxEffort, resolvedUpstreamModel);
  // The selected wire ID already encodes effort. Don't send a second,
  // potentially contradictory thinking budget alongside that preset.
  if (provider === "antigravity" && credentials?.antigravityVariant) {
    body = structuredClone(body);
    stripThinkingFields(body);
  }

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = (useTransport?.forceStream ?? PROVIDERS[provider]?.forceStream) === true;
  let stream = providerRequiresStreaming ? true
    : useTransport?.forceStream === false ? body.stream === true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model, {
    enabled: requestLogFileDumpsEnabled,
    logsDir: requestLogsDir,
  });
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Claude Code can identify as Claude while sending OpenAI Chat Completions.
  // Only bypass translation for Claude clients on a native Messages route.
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider) &&
    (clientTool !== "claude" || (sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE));

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) {
    credentials.rawHeaders = clientRawRequest?.headers || {};
    // Capture before translation drops body metadata. Never use _clientSessionId:
    // its generic resolver permits request IDs and account-scoped fallbacks.
    if (provider === "opencode-go") {
      credentials.opencodeGoHeaders = buildOpenCodeGoHeaders({
        headers: credentials.rawHeaders,
        body,
        // Upstream now rejects requests with no session at all. Clients that
        // carry no conversation identity (plain REST callers like
        // email-flight-change) get a stable per-key fallback instead — still
        // hashed before it leaves this process.
        sessionId: apiKey ? `key:${apiKey}` : `conn:${connectionId || "anonymous"}`,
      });
    }
  }

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model, { connectionId });
    if (!capabilityProbe && stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: clientSignal });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") {
      normalizeClaudePassthrough(translatedBody, translatedBody.model);
      if (maxEffort && translatedBody.thinking?.type === "enabled" && typeof translatedBody.thinking.budget_tokens === "number") {
        translatedBody.thinking.budget_tokens = Math.min(translatedBody.thinking.budget_tokens, Math.max(1024, LEVEL_TO_BUDGET[maxEffort]));
      }
    }
  } else {
    translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool);
    if (!translatedBody) {
      trackPendingRequest(model, provider, connectionId, false, true, apiKey, requestId);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
    stripContinuityFields(translatedBody);
  }

  // Devin's Messages builder must receive the original blocks, cache marks and
  // thinking signatures. The OpenAI pivot is deliberately bypassed for this
  // provider's native Messages input only; its response remains OpenAI SSE.
  if (provider === "devin" && sourceFormat === FORMATS.CLAUDE) {
    translatedBody._devinNative = body;
  }

  // Discrete Gemini presets encode the selected effort in the ID *and*, for an
  // explicit request, in generationConfig. Use the account directory level, not
  // the spelling of a legacy ID or the original pre-ceiling request.
  if (provider === "antigravity" && translatedBody.request) {
    const tc = antigravityThinkingConfig(upstreamModel, credentials?.antigravityEffort);
    if (tc) (translatedBody.request.generationConfig ||= {}).thinkingConfig = tc;
  }

  // Native multi-endpoint transports must send the same streaming mode that the
  // response handlers expect (Responses defaults to JSON, unlike forced Chat).
  if (useTransport?.forceStream !== undefined) translatedBody.stream = stream;

  // Dedupe duplicate built-in tools when equivalent MCP tools are present (Claude clients only).
  if (clientTool === "claude" && Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools);
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account).
  // routeLine bypasses the normal INFO threshold so routing remains observable
  // with the production default LOG_LEVEL=WARN. Fall back for open-sse consumers.
  const writeRouteLine = log?.routeLine || log?.line;
  if (writeRouteLine) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    if (mouseRecord) parts.push(`MOUSE:${mouseRecord.name || mouseRecord.id.slice(0, 8)}`);
    // Correlate this dispatch with the routing WARN lines and usage row that
    // share the same id — without it, concurrent failures can only be matched by
    // guessing from timestamps.
    parts.push(`reqId:${requestId.slice(0, 8)}`);
    writeRouteLine(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = !capabilityProbe && clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // RTK: compress tool_result content
  const rtkStats = compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);
  const rtkLine = formatRtkLog(rtkStats);
  if (rtkLine) console.log(rtkLine);

  // Parallel execution of token-savers: Headroom and PXPIPE run concurrently
  // to avoid worst-case 18s TTFT penalty (9s + 9s sequential timeouts). Combined
  // timeout budget instead of sequential: both complete within ~3-5s total.
  const headroomDiagnostics = {};
  let headroomStats = null;
  let pxpipeResult = null;

  // Track parallel operations for unified error handling
  const parallelOps = [];

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  if (tokenSaverEnabled && headroomEnabled && headroomUrl) {
    parallelOps.push(
      compressWithHeadroom(translatedBody, {
        enabled: true, url: headroomUrl, model: upstreamModel, format: finalFormat,
        compressUserMessages: headroomCompressUserMessages, diagnostics: headroomDiagnostics
      }).catch(err => {
        // Fail-open: log error but don't break the request
        if (headroomDiagnostics && !headroomDiagnostics.reason) {
          headroomDiagnostics.reason = `headroom failed: ${err?.message || String(err)}`;
        }
        return null;
      })
    );
  }

  // PXPIPE: image bulky context (Claude-format bodies only)
  if (pxpipeEnabled && !capabilityProbe) {
    parallelOps.push(
      compressWithPxpipe(translatedBody, {
        enabled: true, format: finalFormat, model: upstreamModel,
        minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
      }).catch(err => {
        // Fail-open: return null result but preserve error info
        return { body: null, summary: { applied: false, reason: `pxpipe failed: ${err?.message || String(err)}` } };
      })
    );
  }

  // Execute all token-savers in parallel with combined timeout budget
  if (parallelOps.length > 0) {
    const COMBINED_TIMEOUT_MS = 5000; // Combined budget instead of sequential 9s+15s
    const results = await Promise.race([
      Promise.all(parallelOps),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Token-saver combined timeout')), COMBINED_TIMEOUT_MS)
      )
    ]).catch(err => {
      // Timeout or other errors: log but continue with partial/failed results
      log?.warn?.("TOKEN-SAVER", `parallel execution timeout/error: ${err?.message || String(err)}`);
      return parallelOps.map(() => null); // Return nulls for all operations
    });

    if (results) {
      headroomStats = results[0] || null;
      pxpipeResult = results[1] || null;
    }
  }

  // Process Headroom results (now completed in parallel)
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but outbound JSON shrank <5%; provider may bill near-original payload | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Process PXPIPE results (now completed in parallel)
  let pxpipeSummary = null;
  if (pxpipeResult) {
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  const executor = getExecutor(provider);
  compactionDiag?.emit("dispatch", { body: translatedBody });
  trackPendingRequest(model, provider, connectionId, true, false, apiKey, requestId);
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  let requestFinished = false;
  let completeAbortedStream = null;
  const finishRequest = () => {
    if (requestFinished) return;
    requestFinished = true;
    Promise.resolve(onRequestFinished?.()).catch(() => {});
  };
  const streamController = createStreamController({
    onDisconnect: (reason) => {
      compactionDiag?.emit("end", { outcome: "client_abort" });
      // A streaming attempt is settled by the stream pipeline, not by chat.js. If
      // the client goes away before the stream terminates, that settle never
      // happens and the attempt row would sit at outcome=unknown forever. Settle
      // it here as a cancellation; the wrapper is once-only and prefers an
      // already-recorded protocol terminal, so a normal completion is untouched.
      trackPendingRequest(model, provider, connectionId, false, false, apiKey, requestId);
      if (completeAbortedStream) completeAbortedStream("cancelled", "client_abort");
      else saveFailedUsage("cancelled");
      try { routingObserver?.settleCancelled?.({ terminalReason: "client_abort" }); } catch { /* telemetry is fail-open */ }
      finishRequest();
      if (onDisconnect) onDisconnect(reason);
    },
    onError: (error) => {
      compactionDiag?.emit("end", { outcome: error?.name === "AbortError" ? "client_abort" : "stream_error" });
      trackPendingRequest(model, provider, connectionId, false, false, apiKey, requestId);
      if (completeAbortedStream) completeAbortedStream(error?.name === "AbortError" ? "cancelled" : "failed", error?.name === "AbortError" ? "client_abort" : "stream_error", streamFailureCode(error));
      else saveFailedUsage(error?.name === "AbortError" ? "cancelled" : "error", null, error?.name === "AbortError" ? null : error);
      try {
        if (error?.name === "AbortError") routingObserver?.settleCancelled?.({ terminalReason: "client_abort" });
        else routingObserver?.settleFailed?.({ terminalReason: "stream_error" });
      } catch { /* telemetry is fail-open */ }
      finishRequest();
    },
    onComplete: () => {
      compactionDiag?.emit("end", { outcome: "response_complete" });
      finishRequest();
    },
    log, provider, model, reqTag,
    clientSignal,
  });

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
  };

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  // Diagnostic (observation only): a turn that hangs shows only the routing lines
  // and then silence for 300s+, with no requestDetail and no networkTraffic row —
  // which means it never got a response back to this point. This reports WHILE the
  // executor is still running, so a hang names the provider/model and the elapsed
  // time instead of leaving nothing to go on. Nothing here aborts anything.
  const execDiagT0 = Date.now();
  const execDiagTimer = setTimeout(() => {
    log?.errorLine?.("", "🔬", `CHATCORE-STAGE | ${provider}/${model} | STILL IN executor.execute for ${Date.now() - execDiagT0}ms`);
  }, 30000);
  execDiagTimer.unref?.();
  try {
    if (capabilityProbe) onProbeDispatch?.({ body: translatedBody, format: finalFormat });
    if (routing.timing) routing.timing.preDispatchMs = Date.now() - requestStartTime;
    const result = await executor.execute({ model, body: translatedBody, stream, credentials, signal: streamController.signal, log, proxyOptions, overloadDeadline, hasFallback, requestId, onStreamUpstreamError });
    if (routing.timing && result.timing) Object.assign(routing.timing, result.timing);
    clearTimeout(execDiagTimer);
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
    compactionDiag?.emit("headers", { body: finalBody || translatedBody, status: providerResponse.status });
  } catch (error) {
    clearTimeout(execDiagTimer);
    compactionDiag?.emit("end", { outcome: error?.name === "AbortError" ? "client_abort" : "executor_error", error: { type: error?.name } });
    trackPendingRequest(model, provider, connectionId, false, true, apiKey, requestId);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY}` }).catch(() => { });
    saveFailedUsage(error.name === "AbortError" ? "cancelled" : "error", error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY, error);
    if (!internalRequest) saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, requestId, mouse: mouseRecord,
      originalModel: routing.originalModel,
      executedModel: routing.executedModel,
      routing,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: error.name === "AbortError" ? 499 : 502, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (error.name === "AbortError") {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Inspect structured restriction evidence before attempting auth recovery.
  // A first-output SSE gate may have preserved it on an HTTP-shaped response.
  let accountRestricted = isWorkBuddyRestriction(provider, providerResponse.__smUpstreamError?.body);
  if (!accountRestricted && providerResponse.status === HTTP_STATUS.FORBIDDEN) {
    try { accountRestricted = isWorkBuddyRestriction(provider, await providerResponse.clone().text()); } catch { /* Keep normal error parsing. */ }
  }
  // A restriction is not an expired token; never refresh or resend it.
  if (!accountRestricted && !executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        const result = await executor.refreshCredentials(credentials, log);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({ model, body: translatedBody, stream, credentials, signal: streamController.signal, log, proxyOptions, overloadDeadline, hasFallback, requestId, onStreamUpstreamError });
          if (routing.timing && retryResult.timing) Object.assign(routing.timing, retryResult.timing);
          let retryRestricted = isWorkBuddyRestriction(provider, retryResult.response.__smUpstreamError?.body);
          if (!retryRestricted && retryResult.response.status === HTTP_STATUS.FORBIDDEN) {
            try { retryRestricted = isWorkBuddyRestriction(provider, await retryResult.response.clone().text()); } catch { /* Preserve normal auth handling. */ }
          }
          if (retryResult.response.ok || retryRestricted) {
            providerResponse = retryResult.response;
            finalBody = retryResult.transformedBody;
            providerUrl = retryResult.url;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
          }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
        // Persist a permanent-failure marker so shouldRefreshCredentials stops
        // retrying this dead refresh token on every request. Without this the
        // failure lived only in this call's return value, so the stored row kept
        // the same dead token and the next request attempted it again — measured
        // in production as ~510 identical failures over 9 hours.
        if (newCredentials?.lastRefreshFailureAt && onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `failed to record refresh failure: ${e.message}`); }
        }
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    trackPendingRequest(model, provider, connectionId, false, true, apiKey, requestId);
    const parsed = await parseUpstreamError(providerResponse, executor);
    const { statusCode, message, resetsAtMs } = parsed;
    // An executor that produced this error by translating an upstream *in-stream*
    // failure (HTTP 200 carrying an SSE error event) attaches the original
    // payload. Prefer it over the HTTP-shaped one so the record keeps the raw
    // upstream body and the true origin, instead of being indistinguishable from
    // a real upstream HTTP error status.
    const upstreamError = providerResponse.__smUpstreamError || parsed.upstreamError;
    const requestRefusal = provider === "antigravity" && isAntigravityRequestRefusal(providerResponse, upstreamError.body, finalBody);
    if (requestRefusal) upstreamError.failureKind = ANTIGRAVITY_REQUEST_REFUSAL;
    compactionDiag?.emit("end", { status: statusCode, outcome: "upstream_rejected", error: upstreamError?.body || message, body: finalBody || translatedBody });
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    saveFailedUsage("upstream", statusCode, upstreamError?.body || message);
    if (!internalRequest) saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, requestId, mouse: mouseRecord,
      originalModel: routing.originalModel,
      executedModel: routing.executedModel,
      routing,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null, ...(requestRefusal && { failureKind: ANTIGRAVITY_REQUEST_REFUSAL }) },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    if (log?.errorLine) {
      const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
      const source = upstreamError?.layer || "provider";
      const raw = upstreamError?.body && upstreamError.body !== message ? `\n    BODY: ${String(upstreamError.body).slice(0, 1000)}` : "";
      log.errorLine(reqTag, "✗", `UPSTREAM ${statusCode} · ${source} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}${raw}`);
    }
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    if (requestRefusal) {
      const result = createErrorResult(HTTP_STATUS.BAD_REQUEST, "Antigravity returned HTTP 429 for this request’s system instructions; no account cooldown was applied.", null, upstreamError);
      result.blockedReason = ANTIGRAVITY_REQUEST_REFUSAL;
      result.response[Symbol.for(ANTIGRAVITY_REQUEST_REFUSAL)] = true;
      return result;
    }
    const result = createErrorResult(statusCode, errMsg, resetsAtMs, upstreamError);
    if (isWorkBuddyRestriction(provider, upstreamError?.body)) result.response = workBuddyRestrictionResponse(errMsg);
    return result;
  }

  // Request statistics and the console detail drawer must reflect real traffic.
  // Keep a bounded requestDetails history (configured by the observability
  // retention setting) for every routed request, including the debug widget.
  const captureRequestDetails = !internalRequest;
  const claudeArrival = captureRequestDetails && clientRequestedStreaming && providerResponseFormat === FORMATS.CLAUDE
    ? createClaudeFirstArrival(requestStartTime, sourceFormat === FORMATS.CLAUDE) : null;
  const sharedCtx = { claudeArrival, provider, model, originalModel: routing.originalModel, executedModel: routing.executedModel, routing, routingObserver, body, stream, translatedBody, finalBody, requestStartTime, requestId, trafficRequestId, startedAt, connectionId, mouse: mouseRecord, apiKey, clientRawRequest, onRequestSuccess, onStreamUpstreamError, pxpipe: pxpipeSummary, reqTag, log, observabilityEnabled: captureRequestDetails, observabilityMaxJsonChars, recordUsage: !internalRequest };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  const trackDone = () => trackPendingRequest(model, provider, connectionId, false, false, apiKey, requestId);

  // A provider can answer `stream: true` with one complete JSON reply instead of
  // a stream. Read as a stream that reply yields no event at all, so a turn that
  // actually succeeded was recorded — and shown to the client — as an empty
  // response. Re-frame it as the stream its own protocol would have sent, before
  // any streaming path reads it; Magpie does the same in wholeAsStream.
  if (providerResponse.ok && (stream || providerRequiresStreaming)) {
    try {
      const asStream = await wholeReplyAsStream(providerResponse, providerResponseFormat, { streamingClient: clientRequestedStreaming, rawArrival: claudeArrival?.raw });
      if (asStream) providerResponse = asStream;
    } catch (e) {
      log?.warn?.("WHOLE", `${provider}/${model} | whole-reply re-framing skipped: ${e?.message || e}`);
    }
  }

  // Provider forced streaming but client wants JSON
  if (!clientRequestedStreaming && providerRequiresStreaming) {
    const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, trackDone, appendLog, streamController });
    if (result) {
      compactionDiag?.emit("end", { status: result.status || result.response?.status, outcome: result.success ? "json_response_ready" : "response_failed", error: result.upstreamError?.body });
      streamController.handleComplete(); return result;
    }
  }

  // True non-streaming response
  if (!stream) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, trackDone, appendLog, streamController });
    compactionDiag?.emit("end", { status: result.status || result.response?.status, outcome: result.success ? "json_response_ready" : "response_failed", error: result.upstreamError?.body });
    streamController.handleComplete();
    return result;
  }

  // Streaming response
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  // Transport failures bypass TransformStream.flush. Finalize the same bounded,
  // once-only detail/usage callback so a disconnect cannot leave a success row.
  completeAbortedStream = (outcome, terminalReason, failureCode = null) => onStreamComplete(null, null, null, { outcome, terminalReason, ...(failureCode ? { failureCode } : {}) });
  const compactionStreamStatus = providerResponse.status;
  const onCompactionStreamComplete = compactionDiag ? (...args) => {
    compactionDiag.emit("end", { status: compactionStreamStatus, outcome: "stream_usage_complete" });
    return onStreamComplete(...args);
  } : onStreamComplete;
  return handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete: onCompactionStreamComplete, streamDetailId,
    onStreamAbortReady: (complete) => { completeAbortedStream = complete; },
  });
}

// Stream failures carry our own fixed codes (see utils/streamHandler.js). Only
// those are forwarded, so no upstream text can reach the usage row this way.
const STREAM_FAILURE_CODES = new Set(["UPSTREAM_VISIBLE_STALL", "UPSTREAM_STALL"]);
function streamFailureCode(error) {
  if (!STREAM_FAILURE_CODES.has(error?.code)) return null;
  if (error.code === "UPSTREAM_VISIBLE_STALL" && typeof error.stallCause === "string") return `${error.code}:${error.stallCause}`;
  return error.code;
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
