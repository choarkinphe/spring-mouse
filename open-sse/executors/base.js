import { randomUUID } from "node:crypto";
import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS, NON_STREAM_RESPONSE_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { dispatchMouseTask } from "../../src/lib/mouse/tunnel.js";
import { createRequestSizeDiagnostics } from "../utils/requestSizeDiagnostics.js";
import { runWithAbortDeadline } from "../utils/abortable.js";

function abortError(reason) {
  if (reason?.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : (reason ? String(reason) : "The operation was aborted");
  const error = new Error(message, reason instanceof Error ? { cause: reason } : undefined);
  error.name = "AbortError";
  return error;
}

// Discarded error responses must release their socket before backoff/fallback.
// Abort also covers bodies locked by a provider retry hook; cancellation must
// never delay the next attempt if a custom stream has a hanging cancel hook.
function discardResponse(response, controller) {
  controller.abort();
  try { Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch { /* already consumed/locked */ }
}

/**
 * Wait for a retry delay without retaining the request after its client has
 * disconnected. `setTimeout` alone leaves retries pending until the full
 * backoff expires, even though no caller can consume the result.
 */
function waitForRetry(delayMs, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  if (!signal) return new Promise(resolve => setTimeout(resolve, delayMs));

  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal.reason));
    };

    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true, url = null, model = null, conversation = null) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async executeViaMouse({ model, body, stream, credentials, signal, log, proxyOptions = null, requestId = null, overloadDeadline = null }) {
    const mouse = credentials.mouseExecution;
    if (!mouse?.mouseId) {
      throw new Error("Selected Mouse is not ready for task execution");
    }
    if (proxyOptions?.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
      throw new Error("Connection proxy is configured in Spring; Mouse transport requires the proxy to run on the Mouse host");
    }
    if (signal?.aborted) throw abortError(signal.reason);
    const remainingMs = () => Number.isFinite(overloadDeadline) ? overloadDeadline - Date.now() : Infinity;
    const checkDeadline = () => {
      if (remainingMs() <= 0) {
        const error = new Error("Mouse dispatch deadline exceeded");
        error.name = "TimeoutError";
        throw error;
      }
    };
    checkDeadline();

    const taskId = randomUUID();
    const targetUrl = this.buildUrl(model, stream, 0, credentials);
    const transformedBody = this.transformRequest(model, body, stream, credentials);
    const headers = this.buildHeaders(credentials, stream, targetUrl, model);

    log?.debug?.("MOUSE", `${this.provider.toUpperCase()} | task=${taskId} | mouse=${mouse.mouseId}`);
    // The node dialled Spring, so there is no endpoint to post to: the task goes
    // down the node's tunnel and comes back as a replayed upstream response.
    const bodyStr = JSON.stringify(transformedBody);
    const sizeDiag = createRequestSizeDiagnostics({ provider: this.provider, model,
      connectionId: credentials.connectionId, requestId, transport: "mouse",
      serialized: bodyStr, body: transformedBody, log });
    let upstream;
    const waitController = new AbortController();
    const taskSignal = signal ? AbortSignal.any([signal, waitController.signal]) : waitController.signal;
    const dispatchStarted = Date.now();
    try {
      checkDeadline();
      // One waiting budget covers both acknowledgement and response headers.
      // Stop the remote work too; merely abandoning the promise wastes capacity.
      upstream = await runWithAbortDeadline(() => dispatchMouseTask(mouse.mouseId, {
        taskId,
        signal: taskSignal,
        request: {
          method: "POST",
          url: targetUrl,
          headers,
          body: bodyStr,
          proxyOptions,
        },
      }), { signal, timeoutMs: remainingMs(), timeoutMessage: "Mouse response deadline exceeded",
        onTimeout: error => waitController.abort(error) });
      sizeDiag?.response(upstream.status);
    } catch (error) {
      sizeDiag?.error(error);
      throw error;
    }

    return {
      response: new Response(upstream.body, { status: upstream.status, headers: upstream.headers }),
      url: targetUrl,
      headers,
      transformedBody,
      timing: { upstreamHeadersMs: Math.max(0, Date.now() - dispatchStarted) },
    };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, requestId = null, overloadDeadline = null, hasFallback = false, retryWithinEndpoint = true }) {
    if (credentials?.mouseExecution) {
      return await this.executeViaMouse({ model, body, stream, credentials, signal, log, proxyOptions, requestId, overloadDeadline });
    }

    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const remainingMs = () => Number.isFinite(overloadDeadline) ? overloadDeadline - Date.now() : Infinity;
    const checkDeadline = () => {
      if (signal?.aborted) throw abortError(signal.reason);
      if (remainingMs() <= 0) {
        const error = new Error("Upstream dispatch deadline exceeded");
        error.name = "TimeoutError";
        throw error;
      }
    };

    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry via retryConfig[statusKey]. Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    const tryRetry = async (urlIndex, statusKey, reason, response = null, controller = null, sent = null) => {
      // The router can try another channel. Repeating the same failed endpoint
      // here consumes its fallback budget and re-uploads a potentially huge body.
      if (hasFallback || !retryWithinEndpoint) return false;
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts) return false;
      // Hook: subclass may derive delay from the response (headers/body). null → skip retry, use fallback.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs, sent);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      if (waitMs >= remainingMs()) return false;
      retryAttemptsByUrl[urlIndex]++;
      if (response && controller) discardResponse(response, controller);
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await waitForRetry(waitMs, signal);
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      checkDeadline();
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      // Diagnostic (observation only): transformRequest runs BEFORE the fetch and
      // has no timeout of its own, so a provider that walks a multi-megabyte body
      // there would hang the turn with nothing in the log to show for it. Reports
      // only if the stage is still running after 30s — a healthy transform is
      // milliseconds on this provider.
      const tStart = Date.now();
      const tTimer = setTimeout(() => {
        log?.errorLine?.("", "🔬", `FETCH-STAGE | ${this.provider} | STILL IN transformRequest for ${Date.now() - tStart}ms`);
      }, 30000);
      tTimer.unref?.();
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      clearTimeout(tTimer);
      const headers = this.buildHeaders(credentials, stream, url, model, body);

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      // Abort if upstream doesn't return response headers within connection timeout
      const connectCtrl = new AbortController();
      checkDeadline();
      // A non-streaming upstream sends headers only once the whole reply is
      // written, so the header wait is the generation time. A 60s connect bound
      // turned every long JSON turn (large Claude contexts) into a 502.
      const headerWaitMs = stream === false
        ? Math.max(this.config?.timeoutMs || 0, NON_STREAM_RESPONSE_TIMEOUT_MS)
        : (this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS);
      const timeoutMs = Math.min(headerWaitMs, remainingMs());
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      let sizeDiag = null;
      try {
        const bodyStr = JSON.stringify(transformedBody);
        sizeDiag = createRequestSizeDiagnostics({ provider: this.provider, model,
          connectionId: credentials?.connectionId, requestId, urlIndex,
          retry: retryAttemptsByUrl[urlIndex], serialized: bodyStr, body: transformedBody, log });
        const fetchT0 = Date.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | connectTimeout=${timeoutMs}ms`);
        const response = await runWithAbortDeadline(() => proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal
        }, proxyOptions), {
          signal, timeoutMs, timeoutMessage: "fetch connect timeout",
          onTimeout: error => connectCtrl.abort(error),
        });
        const upstreamHeadersMs = Math.max(0, Date.now() - fetchT0);
        sizeDiag?.response(response.status);
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        if (await tryRetry(urlIndex, response.status, `status ${response.status}`, response, connectCtrl, transformedBody)) { urlIndex--; continue; }

        if (this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          discardResponse(response, connectCtrl);
          continue;
        }

        return { response, url, headers, transformedBody, timing: { upstreamHeadersMs } };
      } catch (error) {
        sizeDiag?.error(error);
        lastError = error;
        if (signal?.aborted) throw abortError(signal.reason);
        checkDeadline();
        const isConnectTimeout = connectCtrl.signal.aborted && error.name === "AbortError";
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isConnectTimeout ? " (connect timeout)" : ""}`);
        // Connect timeout is internal — convert to retryable network error, don't propagate AbortError
        if (error.name === "AbortError" && !isConnectTimeout) throw error;

        // Map network/fetch exceptions to 502 retry config
        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${error.message}"`)) { urlIndex--; continue; }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
