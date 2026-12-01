import { withNetworkTraffic } from "@/lib/networkTraffic.js";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  AI_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getComboByName, getCustomModels, getModelAliases, getSettings } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { withQoderProviderRegion } from "open-sse/shared/qoder/constants.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capabilitiesFromServiceKind, getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { authorizeApiKey, extractApiKey, resolveApiKeyAccessTags } from "@/sse/services/auth.js";
import { canAccessWithTags, getModelAccessTags, normalizeAccessTags } from "@/shared/utils/accessTags";
import { isComboOnlyKey } from "@/shared/utils/comboOnlyRouting";
import { getActiveComboModels } from "open-sse/services/combo.js";
import { normalizeComboSearch } from "open-sse/services/comboSearch.js";
import { getClaudeMessagesComboError } from "@/shared/utils/claudeMessagesRoute.js";
import { buildAnthropicModelsEnvelope, CLAUDE_DESKTOP_DEFAULT_TIER, CLAUDE_DESKTOP_FALLBACK_CREATED_AT } from "@/shared/utils/claudeDesktopDiscovery.js";
import { resolveHarnessProfiles } from "@/shared/utils/harnessRoute.js";
import { isVisibleModelCatalogRow, shouldUseStaticModelCatalog, hasOfficialModelSnapshot } from "@/shared/utils/providerCustomModels";
import { getModelSyncSnapshots } from "@/lib/db/repos/modelSyncRepo.js";
import { CODEX_NATIVE_IMAGE_MODEL } from "open-sse/config/codexImage.js";

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const LIVE_MODEL_RESOLVERS = {
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => {
    const result = await resolveQoderModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      refreshToken: conn.refreshToken,
      email: conn.email,
      displayName: conn.displayName,
      providerSpecificData: withQoderProviderRegion("qoder", conn.providerSpecificData)
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models.map((m) => ({ id: m.id, name: m.name })),
    };
  },
  "qoder-cn": async (conn) => {
    const result = await resolveQoderModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      refreshToken: conn.refreshToken,
      email: conn.email,
      displayName: conn.displayName,
      providerSpecificData: withQoderProviderRegion("qoder-cn", conn.providerSpecificData),
    });
    return result?.models?.length
      ? { models: result.models.map((m) => ({ id: m.id, name: m.name })) }
      : null;
  },
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between spring-mouse instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // spring-mouse instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  const accessTags = Array.isArray(options.accessTags) ? normalizeAccessTags(options.accessTags) : null;
  const accessSettings = accessTags === null ? null : await getSettings();
  const modelAccessTags = accessSettings?.modelAccessTags || {};
  const canExposeModel = (model) => accessTags === null || canAccessWithTags(accessTags, getModelAccessTags(modelAccessTags, model?.id));
  // A combo-only key would get 403 for anything but a combo, so list only combos.
  const comboOnly = accessTags !== null && isComboOnlyKey(accessSettings, accessTags);
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter((connection) => connection.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let snapshots = {};
  try { snapshots = await getModelSyncSnapshots(); } catch {}
  let customModels = [];
  try {
    customModels = (await getCustomModels()).filter((model) => isVisibleModelCatalogRow(model, snapshots));
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isDisabled = (alias, modelId) => Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes(modelId);

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  const models = [];

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (combo.isActive === false || !Array.isArray(combo.models) || combo.models.length === 0) continue;
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    if (accessTags !== null && !canAccessWithTags(accessTags, combo.accessTags)) continue;
    const activeComboModels = getActiveComboModels(combo.models, new Date(), accessTags === null ? undefined : accessTags);
    if (!activeComboModels || activeComboModels.length === 0) continue;
    const groupName = combo.groupName?.trim() || null;
    const entry = {
      id: combo.name,
      object: "model",
      // cc-switch groups fetched models by `owned_by`. Keep ungrouped routes in
      // the established combo bucket while projecting configured groups directly.
      owned_by: groupName || "combo",
      is_combo: true,
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    }
    const capabilities = combo.capabilities || {};
    if (Number.isInteger(capabilities.contextWindow) && capabilities.contextWindow > 0) {
      entry.context_window = capabilities.contextWindow;
    }
    const search = normalizeComboSearch(combo.search);
    if (capabilities.vision === true || capabilities.audioInput === true || search) {
      entry.capabilities = {
        ...(capabilities.vision === true ? { vision: true } : {}),
        ...(capabilities.audioInput === true ? { audio_input: true } : {}),
        ...(search ? { search: true } : {}),
      };
    }
    if (combo.kind === "image") {
      entry.kind = "image";
      entry.output_modalities = ["image"];
      entry.modalities = { output: ["image"] };
    }
    models.push(entry);
  }

  // Codex's native Images API is a supported gateway endpoint, not an ID in
  // the upstream chat directory. Publish just that known image route when a
  // connection is enabled; never resurrect the legacy *-image chat aliases or
  // expose all provider models. Discovery does not assert account entitlement.
  if (kindFilter.includes("image") && !comboOnly && activeConnectionByProvider.has("codex")) {
    const alias = getProviderAlias("codex");
    const id = `${alias}/${CODEX_NATIVE_IMAGE_MODEL}`;
    const disabled = [alias, "codex"].some((key) => isDisabled(key, CODEX_NATIVE_IMAGE_MODEL));
    const prefixes = connections.filter((connection) => connection.provider === "codex")
      .map((connection) => connection.providerSpecificData?.prefix)
      .filter(Boolean);
    const requiredTags = getModelAccessTags(modelAccessTags,
      `codex/${CODEX_NATIVE_IMAGE_MODEL}`, id,
      ...prefixes.map((prefix) => `${prefix}/${CODEX_NATIVE_IMAGE_MODEL}`),
      CODEX_NATIVE_IMAGE_MODEL);
    if (!disabled && (accessTags === null || canAccessWithTags(accessTags, requiredTags))) {
      models.push({
        id,
        object: "model",
        owned_by: alias,
        name: "GPT Image (Codex)",
        kind: "image",
        input_modalities: ["text"],
        output_modalities: ["image"],
        modalities: { input: ["text"], output: ["image"] },
      });
    }
  }

  // Public /models endpoints expose configured routes plus supported native
  // image endpoints. Direct chat/provider catalogs remain internal only.
  if (options.includeProviderModels !== true || comboOnly) {
    const seenPublicModelIds = new Set();
    return models.filter((model) => {
      if (!model?.id || seenPublicModelIds.has(model.id) || !canExposeModel(model)) return false;
      if (comboOnly && model.is_combo !== true) return false;
      seenPublicModelIds.add(model.id);
      return true;
    });
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    const aliasToProviderId = Object.fromEntries(
      Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
    );
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = aliasToProviderId[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter) || !shouldUseStaticModelCatalog(providerId, snapshots)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      const allProviderMetadata = PROVIDER_MODELS[staticAlias] || [];
      const providerModels = shouldUseStaticModelCatalog(providerId, snapshots) ? allProviderMetadata : [];
      const enabledModels = conn?.providerSpecificData?.enabledModels;
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        allProviderMetadata.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveCapabilitiesById = new Map();

      const snapshot = snapshots[providerId] || snapshots[staticAlias];
      const snapshotModelIds = (snapshot?.modelIds || []).map((entry) => typeof entry === "string" ? entry : entry?.id).filter(Boolean);
      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(new Set(enabledModels.filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")))
        : hasOfficialModelSnapshot(providerId, snapshots)
          ? snapshotModelIds
          : providerModels.map((model) => model.id);

      if (isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch) {
        rawModelIds = await fetchCompatibleModelIds(conn);
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure, fall back to
      // whatever rawModelIds already holds.
      const liveResolver = LIVE_MODEL_RESOLVERS[providerId];
      if (liveResolver && !hasExplicitEnabledModels && !skipDynamicFetch && !hasOfficialModelSnapshot(providerId, snapshots)) {
        try {
          const live = await liveResolver(conn);
          if (live?.models?.length) {
            rawModelIds = live.models.map((m) => m.id);
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => [m.id, modelKind(m)])
            );
            liveCapabilitiesById = new Map(
              live.models
                .filter((m) => m?.id && m.capabilities)
                .map((m) => [m.id, m.capabilities])
            );
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const runtimeVariants = allProviderMetadata.filter((model) => model.upstreamModelId && snapshotModelIds.includes(model.upstreamModelId)).map((model) => model.id);
      if (hasOfficialModelSnapshot(providerId, snapshots) && !hasExplicitEnabledModels) rawModelIds = [...new Set([...rawModelIds, ...runtimeVariants])];
      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelCapabilitiesById = new Map();
      const customModelThinkingLevelsById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) {
            customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
            if (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length) customModelThinkingLevelsById.set(modelId, m.thinkingLevels);
            if (m.capabilities && Object.keys(m.capabilities).length > 0) {
              customModelCapabilitiesById.set(modelId, m.capabilities);
            }
          }
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const caps = customModelCapabilitiesById.get(modelId)
          || liveCapabilitiesById.get(modelId)
          || capabilitiesFromServiceKind(customKind || liveKind)
          || (kind === LLM_KIND ? getCapabilitiesForModel(providerId, modelId) : null);
        if (caps) model.capabilities = caps;
        const thinkingLevels = customModelThinkingLevelsById.get(modelId);
        if (thinkingLevels) model.thinking_levels = thinkingLevels;
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = caps?.contextWindow;
          let maxOutput = caps?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if (!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) {
            const fallback = getCapabilitiesForModel(providerId, modelId);
            if (!Number.isFinite(contextWindow)) contextWindow = fallback.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = fallback.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
        }
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id) || !canExposeModel(model)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * The combo to publish to Desktop's model picker. Prefers the Claude Desktop
 * harness mapping and falls back to the legacy `claudeMessagesRoute`, which
 * `resolveHarnessProfiles` already folds into that profile. A provider/model
 * mapping has no combo to publish.
 */
function resolveClaudeDesktopDiscoveryTarget(settings) {
  const profile = resolveHarnessProfiles(settings)["claude-desktop"];
  if (!profile || profile.enabled === false) return "";
  const target = profile.mappings.find((mapping) => !mapping.target.includes("/"))?.target || "";
  return target;
}

/** Desktop requires a family marker to discover opaque combo IDs. */
export async function buildClaudeDesktopModelEntry(settings, accessTags) {
  const route = resolveClaudeDesktopDiscoveryTarget(settings);
  if (!route) return null;

  const combo = await getComboByName(route);
  if (!combo) return null;
  const activeModels = getActiveComboModels(combo.models, new Date(), accessTags ?? undefined);
  if (getClaudeMessagesComboError(combo, activeModels)) return null;
  if (accessTags != null && !canAccessWithTags(accessTags, combo.accessTags)) return null;

  return {
    type: "model",
    id: combo.name,
    display_name: combo.groupName?.trim() ? `${combo.name} · ${combo.groupName.trim()}` : combo.name,
    created_at: combo.createdAt || CLAUDE_DESKTOP_FALLBACK_CREATED_AT,
    anthropic_family_tier: CLAUDE_DESKTOP_DEFAULT_TIER,
    is_family_default: true,
  };
}

/**
 * GET /v1/models - OpenAI-compatible chat routes and discoverable image models.
 * Image entries declare output_modalities so clients need not guess capability.
 * For capability-filtered lists use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 *
 * The envelope follows anthropic-version when present. Both envelopes mark the
 * selected combo because Desktop discovery does not always send that header.
 */
async function handleGET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another spring-mouse fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const apiKey = extractApiKey(request);
    const settings = await getSettings();
    const authFailure = await authorizeApiKey(apiKey, { request, requireApiKey: settings.requireApiKey === true });
    if (authFailure) return authFailure;
    const accessTags = await resolveApiKeyAccessTags(apiKey);

    if (request?.headers?.get("anthropic-version")) {
      const entry = await buildClaudeDesktopModelEntry(settings, accessTags);
      return Response.json(buildAnthropicModelsEnvelope(entry ? [entry] : []), {
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }

    const models = await buildModelsList([LLM_KIND, "image"], { skipDynamicFetch, accessTags });
    const entry = await buildClaudeDesktopModelEntry(settings, accessTags);
    const data = models.map(model => model.id === entry?.id ? { ...model, ...entry } : model);
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}


export async function GET(request) {
  return withNetworkTraffic(request, (monitoredRequest) => handleGET(monitoredRequest));
}
