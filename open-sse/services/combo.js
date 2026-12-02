import { ANTIGRAVITY_REQUEST_REFUSAL } from "../shared/antigravityRequestRefusal.js";
/**
 * Shared combo (model combo) handling with fallback support
 */

import { checkFallbackError, formatRetryAfter } from "./accountFallback.js";
import { errorResponse, unavailableResponse } from "../utils/error.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
export { DEFAULT_COMBO_CAPABILITIES, normalizeComboCapabilities, getComboCapabilityValidationError, getUnsupportedComboRequestCapability, getComboModelsForRequest } from "./comboCapabilities.js";
import { extractTextContent } from "../translator/formats/gemini.js";
import { canAccessWithTags, normalizeAccessTags } from "../../src/shared/utils/accessTags.js";
import { isScheduleActive, normalizeScheduleForStorage } from "../../src/shared/utils/schedule.js";

const AUTO_TIERS = new Set(["fast", "balanced", "strong"]);

// Reasoning ceilings accepted for combo members.
export const MEMBER_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Weighted rotation: a member weighing 3 takes three requests for every one a
// member weighing 1 takes. Bounded so one entry cannot starve the rest.
export const MEMBER_WEIGHT_MIN = 1;
export const MEMBER_WEIGHT_MAX = 1000;
export const DEFAULT_MEMBER_WEIGHT = 1;

// Hard capabilities = input modalities; missing one drops request data (e.g. image
// stripped). Must be prioritized. Soft (e.g. search) only degrades a feature.
const HARD_CAPS = new Set(["vision", "pdf", "audioInput", "videoInput"]);

// Prefixes used when flattening tool turns into plain prose for panel models.
const TOOL_CALL_PREFIX = "[Called tools: ";
const TOOL_RESULT_PREFIX = "[Tool result: ";

// Flatten tool turns into prose so panel models keep the context but can't loop
// on tools: drop the request's tools, turn tool/function results into assistant
// text, and inline assistant tool_calls names instead of the structured field.
function flattenToolHistory(messages) {
  return messages
    .filter((msg) => msg)
    .map((msg) => {
      if (msg.role === "tool" || msg.role === "function") {
        return { role: "assistant", content: `${TOOL_RESULT_PREFIX}${extractTextContent(msg.content) || String(msg.content ?? "")}]` };
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const { tool_calls, ...rest } = msg;
        const names = tool_calls.map((c) => c?.function?.name || c?.name || "tool").join(", ");
        const base = extractTextContent(rest.content) || (typeof rest.content === "string" ? rest.content : "");
        return { ...rest, content: `${base}${base ? "\n" : ""}${TOOL_CALL_PREFIX}${names}]` };
      }
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some((c) => c.type === "tool_use");
        const hasToolResult = msg.content.some((c) => c.type === "tool_result");
        if (hasToolUse || hasToolResult) {
          const textParts = [];
          const toolNames = [];
          const toolResults = [];
          for (const block of msg.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") toolNames.push(block.name || "tool");
            if (block.type === "tool_result") toolResults.push(extractTextContent(block.content) || String(block.content ?? ""));
          }
          const { ...rest } = msg;
          let newContent = textParts.join("\n");
          if (toolNames.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_CALL_PREFIX}${toolNames.join(", ")}]`;
          }
          if (toolResults.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_RESULT_PREFIX}${toolResults.join("\n")}]`;
          }
          return { ...rest, content: newContent };
        }
      }
      return msg;
    });
}

// Reorder combo models by capability fit. Stable; never drops a model (fallback intact).
// Tier 0: satisfies all hard + all soft. Tier 1: all hard only. Tier 2: rest.
export function reorderByCapabilities(models, required) {
  if (!required || required.size === 0 || !Array.isArray(models) || models.length <= 1) return models;
  const hard = [...required].filter((c) => HARD_CAPS.has(c));
  const soft = [...required].filter((c) => !HARD_CAPS.has(c));

  const tierOf = (entry) => {
    const modelStr = comboModelIdentifier(entry);
    const slash = typeof modelStr === "string" ? modelStr.indexOf("/") : -1;
    const provider = slash > 0 ? modelStr.slice(0, slash) : "";
    const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
    const caps = getCapabilitiesForModel(provider, model);
    if (!hard.every((c) => caps[c] === true)) return 2;
    return soft.every((c) => caps[c] === true) ? 0 : 1;
  };

  // Stable sort by tier (Array.prototype.sort is stable in modern engines).
  const sorted = models
    .map((m, i) => ({ m, i, t: tierOf(m) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map((x) => x.m);
  return sorted.every((entry, index) => entry === models[index]) ? models : sorted;
}

/**
 * In-process rotation state per combo, used when the caller supplies no shared
 * cursor (standalone engine, tests, or Redis unavailable).
 *
 * This is a FALLBACK, not the source of truth: a process-local cursor means two
 * workers each start at index 0 and a restart resets the rotation, so traffic
 * does not actually spread. The app passes `rotationCount` into
 * handleComboChat to make it shared.
 * @type {Map<string, { index: number, consecutiveUseCount: number }>}
 */
const comboRotationState = new Map();

// Trailing run of items after the last assistant/model turn = the current user
// turn. It may span several messages (e.g. text + image split across blocks),
// so we return all of them. History media (older turns) must not pin the combo
// to a vision model — those get stripped + placeholdered downstream instead.
function trailingUserItems(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const isAssistant = (r) => r === "assistant" || r === "model";
  let i = arr.length - 1;
  while (i >= 0 && !isAssistant(arr[i]?.role)) i--;
  return arr.slice(i + 1);
}

// Detect which capabilities a request needs. Modalities (vision/pdf) are scanned
// only on the current user turn; "search" is request-wide (lives in tools).
// Returns a Set of: "vision" | "pdf" | "search".
export function detectRequiredCapabilities(body) {
  const required = new Set();
  if (!body || typeof body !== "object") return required;

  const addByMime = (mime) => {
    if (typeof mime !== "string") return;
    if (mime.startsWith("image/")) required.add("vision");
    else if (mime === "application/pdf") required.add("pdf");
    else if (mime.startsWith("audio/")) required.add("audioInput");
    else if (mime.startsWith("video/")) required.add("videoInput");
  };

  const scanBlock = (b) => {
    if (!b || typeof b !== "object") return;
    const t = b.type;
    if (t === "image_url" || t === "image" || t === "input_image") required.add("vision");
    if (t === "input_audio" || t === "audio_url" || t === "audio") required.add("audioInput");
    if (t === "input_video" || t === "video_url" || t === "video") required.add("videoInput");
    if (t === "file" || t === "document" || t === "input_file") {
      // Infer modality from embedded mime when available; fall back to pdf for generic files.
      let fmime = null;
      if (b.input_audio?.format) fmime = `audio/${b.input_audio.format}`;
      else if (b.file?.file_data) fmime = String(b.file.file_data).match(/^data:([^;,]+)/)?.[1];
      else if (b.source?.media_type) fmime = b.source.media_type;
      else if (b.source?.data) fmime = String(b.source.data).match(/^data:([^;,]+)/)?.[1];
      if (fmime) addByMime(fmime);
      else required.add("pdf");
    }
    // gemini parts: inlineData/fileData carry a mime
    addByMime(b.inlineData?.mimeType || b.fileData?.mimeType);
  };

  const scanContent = (content) => {
    if (Array.isArray(content)) for (const b of content) scanBlock(b);
  };

  const scanMessage = (m) => {
    if (!m || typeof m !== "object") return;

    // Ollama / Hermes images array (strings or objects)
    if (Array.isArray(m.images) && m.images.length > 0) {
      required.add("vision");
    }

    // Vercel AI SDK / Hermes attachments / experimental_attachments
    const attachments = m.experimental_attachments || m.attachments;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (!att) continue;
        const mime = att.contentType || att.mediaType || (typeof att.url === "string" && att.url.match(/^data:([^;,]+)/)?.[1]);
        if (mime) addByMime(mime);
        else if (att.url || att.data) required.add("vision");
      }
    }

    // Direct message-level modality properties
    if (m.image_url || m.image) required.add("vision");
    if (m.audio_url || m.audio) required.add("audioInput");

    // Scan array content blocks
    scanContent(m.content);

    // Scan string content for embedded data URIs
    if (typeof m.content === "string") {
      if (m.content.includes("data:image/")) required.add("vision");
      else if (m.content.includes("data:audio/")) required.add("audioInput");
      else if (m.content.includes("data:application/pdf")) required.add("pdf");
    }
  };

  // Modalities: current user turn only (trailing user run across each known shape).
  for (const m of trailingUserItems(body.messages)) scanMessage(m);              // openai / claude / hermes / ollama
  for (const it of trailingUserItems(body.input)) scanContent(it.content);       // responses
  const contents = body.contents || body.request?.contents;                      // gemini / antigravity
  for (const c of trailingUserItems(contents)) scanContent(c.parts);

  // Merely offering optional tools need not force tool support. A forced call
  // or structured tool history does require it for the conversation to survive.
  if (body.tool_choice === "required" || body.tool_choice?.type === "function"
    || body.tool_choice?.type === "tool" || body.tool_choice?.type === "any"
    || (body.messages || []).some((message) => message?.role === "tool" || message?.tool_calls?.length
      || message?.content?.some?.((block) => block?.type === "tool_use" || block?.type === "tool_result"))) required.add("tools");

  // search: temporarily disabled in auto-switch (feature not wired yet).

  return required;
}

function normalizeStickyLimit(stickyLimit) {
  const parsed = Number.parseInt(stickyLimit, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

// Time-window parsing and validation live in src/shared/utils/schedule.js: the
// dashboard has to accept exactly what this path accepts, and a second copy of
// these rules is how the two ends drift apart.

/**
 * Normalize combo model nodes for storage. Plain strings remain unchanged;
 * object nodes are only accepted when they carry a valid model and schedule.
 */
export function normalizeComboModelsForStorage(models) {
  if (!Array.isArray(models)) return null;

  const normalized = [];
  for (const entry of models) {
    if (typeof entry === "string") {
      const model = entry.trim();
      if (!model) return null;
      normalized.push(model);
      continue;
    }

    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const model = String(entry.model || "").trim();
    if (!model) return null;
    const schedule = normalizeScheduleForStorage(entry.schedule);
    if (schedule === null && entry.schedule != null) return null;
    const accessTags = normalizeAccessTags(entry.accessTags);
    const autoTier = AUTO_TIERS.has(entry.autoTier) ? entry.autoTier : null;
    const effort = normalizeMemberEffort(entry.effort);
    // An explicitly-given but unrecognized effort is a configuration error, not
    // a silent downgrade to "whatever the agent asked for".
    if (effort === null && entry.effort != null && entry.effort !== "") return null;
    const weight = entry.weight == null ? null : normalizeMemberWeight(entry.weight);
    const quota = normalizeMemberQuota(entry.quota);
    normalized.push(schedule || accessTags.length > 0 || autoTier || effort || quota || (weight && weight !== DEFAULT_MEMBER_WEIGHT)
      ? {
        model,
        ...(schedule ? { schedule } : {}),
        ...(accessTags.length > 0 ? { accessTags } : {}),
        ...(autoTier ? { autoTier } : {}),
        ...(effort ? { effort } : {}),
        ...(weight && weight !== DEFAULT_MEMBER_WEIGHT ? { weight } : {}),
        ...(quota ? { quota } : {}),
      }
      : model);
  }
  return normalized;
}

function comboModelIdentifier(entry) {
  return typeof entry === "string" ? entry : String(entry?.model || "");
}

export function comboModelEntry(entry) {
  if (typeof entry === "string") {
    return { model: entry, schedule: null, accessTags: [], autoTier: "balanced", effort: null, weight: DEFAULT_MEMBER_WEIGHT, quota: null };
  }
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    return {
      model: String(entry.model || ""),
      schedule: entry.schedule || null,
      accessTags: normalizeAccessTags(entry.accessTags),
      autoTier: AUTO_TIERS.has(entry.autoTier) ? entry.autoTier : "balanced",
      effort: normalizeMemberEffort(entry.effort),
      weight: normalizeMemberWeight(entry.weight),
      quota: normalizeMemberQuota(entry.quota),
    };
  }
  return { model: "", schedule: null, accessTags: [], effort: null, weight: DEFAULT_MEMBER_WEIGHT, quota: null };
}

const MEMBER_QUOTA_FIELDS = ["fiveHourTokenLimitM", "weeklyTokenLimitM"];

/**
 * A member's own token allowance per API key, in millions of tokens.
 *
 * Only the windows that carry a positive limit are kept; a member with none is
 * unlimited and stores no `quota` at all. An unusable value is dropped rather
 * than rejected: an empty dashboard field means "no limit", not an error.
 */
export function normalizeMemberQuota(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const quota = {};
  for (const field of MEMBER_QUOTA_FIELDS) {
    const parsed = typeof value[field] === "number" ? value[field] : Number(value[field]);
    if (value[field] !== "" && value[field] != null && Number.isFinite(parsed) && parsed > 0) {
      quota[field] = Math.round(parsed * 1000) / 1000;
    }
  }
  return Object.keys(quota).length ? quota : null;
}

/**
 * A member's own reasoning level.
 *
 * Stored on the member rather than baked into the model id, so the id stays a
 * real provider/model (capability lookup, pricing, and the dashboard all match
 * on it). The engine appends it as the existing "model(effort)" suffix at
 * dispatch time — that syntax is already understood end to end, so this adds no
 * new parsing path.
 */
export function normalizeMemberEffort(value) {
  if (value == null || value === "") return null;
  const level = String(value).trim().toLowerCase();
  return MEMBER_EFFORTS.has(level) ? level : null;
}

export function normalizeMemberWeight(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MEMBER_WEIGHT;
  return Math.min(MEMBER_WEIGHT_MAX, Math.max(MEMBER_WEIGHT_MIN, parsed));
}

/**
 * The effort ceiling for a given model id, if any.
 *
 * `models` reaching the dispatch loop is a plain id list, so the configured
 * entries have to be consulted by id. A member that shares an id at two efforts
 * is not expressible here; `normalizeComboModelsForStorage` keeps the first, and
 * the dashboard prevents adding the same id twice anyway.
 */
export function memberEffortFor(memberEntries, modelStr) {
  if (!Array.isArray(memberEntries) || !modelStr) return null;
  const entry = memberEntries.find((candidate) => comboModelIdentifier(candidate) === modelStr);
  return entry ? comboModelEntry(entry).effort : null;
}

export function isComboModelActive(entry, now = new Date()) {
  const { model, schedule } = comboModelEntry(entry);
  if (!model) return false;
  // No schedule means all day. An unusable schedule fails closed on this path:
  // the model list is a permission boundary, so admitting an unschedulable model
  // is worse than hiding it. Account routing makes the opposite call, and
  // schedule.js documents why.
  return isScheduleActive(schedule, now);
}

export function getActiveComboModelEntries(models, now = new Date(), subjectAccessTags) {
  if (!Array.isArray(models) || models.length === 0) return null;
  return models
    .map((entry) => ({ raw: entry, ...comboModelEntry(entry) }))
    .filter((entry) => {
      if (!entry.model || !isComboModelActive(entry.raw, now)) return false;
      return !Array.isArray(subjectAccessTags) || canAccessWithTags(subjectAccessTags, entry.accessTags);
    });
}

export function getActiveComboModels(models, now = new Date(), subjectAccessTags) {
  const entries = getActiveComboModelEntries(models, now, subjectAccessTags);
  return entries?.map((entry) => entry.model) ?? null;
}

/**
 * Every model a combo is *configured* with, in order, de-duplicated, ignoring
 * schedules and access tags. This is the combo's own vocabulary rather than a
 * permission boundary: callers use it to offer the member ids as routing
 * targets (a harness mapping may point straight at `provider/model`), where the
 * operator wants to see what the combo is made of even when a member is outside
 * its window right now. Availability stays a runtime concern — the router
 * re-checks the schedule when the request actually arrives.
 */
export function getComboModelIds(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const ids = [];
  for (const entry of models) {
    const { model } = comboModelEntry(entry);
    if (!model || seen.has(model)) continue;
    seen.add(model);
    ids.push(model);
  }
  return ids;
}

function rotateModelsFromIndex(models, currentIndex) {
  const rotatedModels = [...models];
  for (let i = 0; i < currentIndex; i++) {
    const moved = rotatedModels.shift();
    rotatedModels.push(moved);
  }
  return rotatedModels;
}

/**
 * Which model a round-robin combo serves on request number `count`.
 *
 * Deriving the index from a monotonic counter (rather than mutating stored
 * state) is what lets several workers share one rotation: each worker reads the
 * next value from the shared counter and computes the same answer, with no
 * read-modify-write race and nothing to resynchronise after a restart.
 *
 * `stickyLimit` is how many consecutive requests a model serves before the
 * rotation advances, so request 1..N all land on index 0.
 */
export function rotatedIndexForCount(count, length, stickyLimit = 1) {
  const size = Math.max(1, Math.floor(Number(length) || 1));
  const n = Math.max(1, Math.floor(Number(count) || 1));
  return Math.floor((n - 1) / normalizeStickyLimit(stickyLimit)) % size;
}

/**
 * Which member a weighted combo serves on request number `count`.
 *
 * Weights promise proportions (a member weighing 3 takes three requests for
 * every one a member weighing 1 takes) spread out rather than delivered in one
 * burst. Each request walks a step of 1 across a repeating weighted round and
 * takes whichever member's band the step lands in:
 *
 *   for weights [3, 1], W = 4, the round is a a a b repeating
 *   request n lands at position (n-1) mod W
 *
 * Because the bands sit next to each other, the heaviest member is served in
 * consecutive turns within a round — the proportion is exact, which is what the
 * UI promises. It is also a pure function of `count`, so every worker agrees
 * from one shared counter with no state to reconcile (same property as
 * `rotatedIndexForCount`).
 *
 * @param {number} count - 1-based request number.
 * @param {number[]} weights - One weight per member, in member order.
 * @returns {number} Index into `weights`.
 */
export function weightedMemberIndexForCount(count, weights) {
  const list = Array.isArray(weights) && weights.length ? weights : [1];
  if (list.length === 1) return 0;
  const normalized = list.map((w) => normalizeMemberWeight(w));
  const total = normalized.reduce((sum, w) => sum + w, 0);
  const position = (Math.max(1, Math.floor(Number(count) || 1)) - 1) % total;

  let cursor = 0;
  for (let i = 0; i < normalized.length; i++) {
    cursor += normalized[i];
    if (position < cursor) return i;
  }
  return normalized.length - 1;
}

/**
 * Get rotated model list based on strategy
 * @param {string[]} models - Array of model strings
 * @param {string} comboName - Name of the combo
 * @param {string} strategy - "fallback" or "round-robin"
 * @param {number|string} [stickyLimit=1] - Requests per combo model before switching
 * @returns {string[]} Rotated models array
 */
export function getRotatedModels(models, comboName, strategy, stickyLimit = 1) {
  if (!models || models.length <= 1 || strategy !== "round-robin") {
    return models;
  }

  const rotationKey = comboName || "__default__";
  const normalizedStickyLimit = normalizeStickyLimit(stickyLimit);
  const existingState = comboRotationState.get(rotationKey);
  const state = typeof existingState === "number"
    ? { index: existingState, consecutiveUseCount: 0 }
    : (existingState || { index: 0, consecutiveUseCount: 0 });

  const currentIndex = state.index % models.length;
  const rotatedModels = rotateModelsFromIndex(models, currentIndex);
  const nextUseCount = state.consecutiveUseCount + 1;

  if (nextUseCount >= normalizedStickyLimit) {
    comboRotationState.set(rotationKey, {
      index: (currentIndex + 1) % models.length,
      consecutiveUseCount: 0,
    });
  } else {
    comboRotationState.set(rotationKey, {
      index: currentIndex,
      consecutiveUseCount: nextUseCount,
    });
  }

  return rotatedModels;
}

/**
 * Compute the weighted member order for a request.
 *
 * The chosen member goes first and the rest follow in their configured order as
 * fallbacks, so a weighted combo still fails over exactly like an ordered one —
 * only the first pick is decided by weight.
 */
export function getWeightedModelsForCount(models, count, weights) {
  if (!Array.isArray(models) || models.length <= 1) return models;
  const perMember = Array.isArray(weights) && weights.length
    ? weights
    : models.map((entry) => comboModelEntry(entry).weight);
  return rotateModelsFromIndex(models, weightedMemberIndexForCount(count, perMember));
}

/**
 * Rotate by an explicit request count instead of process-local state.
 *
 * This is the shared-cursor path: the caller reads `count` from a store every
 * worker sees (Redis in the app), so rotation survives restarts and spreads
 * across workers. Pure — no module state is read or written.
 *
 * Covers both count-driven strategies: "round-robin" (equal turns, honouring
 * stickyLimit) and "weighted" (turns in the members' configured proportions).
 */
export function getRotatedModelsForCount(models, count, strategy, stickyLimit = 1, weights = null) {
  if (!Array.isArray(models) || models.length <= 1) return models;
  if (strategy === "weighted") return getWeightedModelsForCount(models, count, weights);
  if (strategy !== "round-robin") return models;
  return rotateModelsFromIndex(models, rotatedIndexForCount(count, models.length, stickyLimit));
}

/**
 * Reset in-memory rotation state when combo/settings change
 * @param {string} [comboName] - Combo name to reset; omit to clear all
 */
export function resetComboRotation(comboName) {
  if (comboName) comboRotationState.delete(comboName);
  else comboRotationState.clear();
}

/**
 * Get combo models from combos data
 * @param {string} modelStr - Model string to check
 * @param {Array|Object} combosData - Array of combos or object with combos
 * @returns {string[]|null} Array of models or null if not a combo
 */
export function getComboModelsFromData(modelStr, combosData, now = new Date(), subjectAccessTags) {
  // Don't check if it's in provider/model format
  if (modelStr.includes("/")) return null;
  
  // Handle both array and object formats
  const combos = Array.isArray(combosData) ? combosData : (combosData?.combos || []);
  
  const combo = combos.find(c => c.name === modelStr);
  if (combo && combo.isActive !== false && combo.models && combo.models.length > 0) {
    return getActiveComboModels(combo.models, now, subjectAccessTags);
  }
  return null;
}

/**
 * Handle combo chat with fallback
 * @param {Object} options
 * @param {Object} options.body - Request body
 * @param {string[]} options.models - Array of model strings to try
 * @param {Function} options.handleSingleModel - Function to handle single model: (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger object
 * @param {string} [options.comboName] - Name of the combo (for round-robin tracking)
 * @param {string} [options.comboStrategy] - Strategy: "fallback" or "round-robin"
 * @param {number|string} [options.comboStickyLimit=1] - Requests per combo model before switching
 * @param {number|null} [options.rotationCount=null] - This request's 1-based position in a
 *   shared rotation counter. When provided, rotation uses it instead of process-local
 *   state, so every worker agrees and a restart does not reset the rotation.
 * @param {boolean} [options.autoSwitch=true] - Float capability-compatible models to
 *   the front. Callers pass false when the operator chose an explicit order, so a
 *   deliberate first pick is not silently overridden.
 * @param {Array<{model: string, weight?: number}>|null} [options.memberEntries=null] - The
 *   configured member entries, used for per-member weights. `models` alone cannot
 *   carry them: it is a plain string list after capability filtering.
 * @param {string|null} [options.pickModel=null] - The member a "manual" combo sends
 *   every request to.
 * @returns {Promise<Response>}
 */
export async function handleComboChat({ body, models, handleSingleModel, log, comboName, comboStrategy, comboStickyLimit = 1, rotationCount = null, autoSwitch = true, memberEntries = null, pickModel = null, comboPath = [], hasFallback = false, fallbackModels = [], deadlineMs = null, signal = null }) {
  if (comboName && comboPath.includes(comboName)) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `Cyclic combo route skipped: ${comboName}`);
  }
  // Keep ancestry local to this branch: a sibling may legitimately reuse a combo.
  const nextPath = comboName ? [...comboPath, comboName] : comboPath;

  // Manual: every request goes to the one member the operator picked, and
  // nothing takes over when it fails. Falling back here would silently undo the
  // choice, so the failure is the answer.
  if (comboStrategy === "manual") {
    const target = pickModel && models.includes(pickModel) ? pickModel : null;
    if (!target) {
      return errorResponse(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        pickModel
          ? `Manual combo "${comboName || "combo"}" pins ${pickModel}, which no active member can serve right now`
          : `Manual combo "${comboName || "combo"}" has no member picked`,
      );
    }
    log.info("COMBO", `Manual combo ${comboName || ""} → ${target}`);
    return handleSingleModel(body, target, { comboPath: nextPath, hasFallback: false, maxEffort: memberEffortFor(memberEntries, target) });
  }

  // Rotation. A shared count wins over local state; weights come from the
  // configured entries so a weighted member keeps its share.
  const weights = Array.isArray(memberEntries)
    ? models.map((model) => comboModelEntry(memberEntries.find((entry) => comboModelIdentifier(entry) === model) || model).weight)
    : null;
  let rotatedModels = Number.isFinite(rotationCount)
    ? getRotatedModelsForCount(models, rotationCount, comboStrategy, comboStickyLimit, weights)
    : getRotatedModels(models, comboName, comboStrategy, comboStickyLimit);

  // Auto-switch: float models that satisfy the request's required capabilities to the front.
  if (autoSwitch) {
    const required = detectRequiredCapabilities(body);
    if (required.size > 0) {
      const reordered = reorderByCapabilities(rotatedModels, required);
      if (reordered[0] !== rotatedModels[0]) {
        log.info("COMBO", `auto-switch for [${[...required].join(",")}] → ${reordered[0]}`);
      }
      rotatedModels = reordered;
    }
  }

  let lastError = null;
  const retryAfterHints = [];
  let lastStatus = null;

  // Compare headers and legacy JSON ISO hints as absolute times. Date.parse is
  // permissive with bare numbers, so only parse date-shaped header values.
  const retryAfterTimestamp = (value, isHeader = false) => {
    if (typeof value !== "string" || !value.trim()) return null;
    const candidate = value.trim();
    const now = Date.now();
    let timestamp;
    if (isHeader && /^\d+$/.test(candidate)) {
      timestamp = now + Number(candidate) * 1000;
    } else if (isHeader
      ? /^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[a-z]+, \d{2}-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i.test(candidate)
      : /^\d{4}-\d{2}-\d{2}T/.test(candidate)) {
      // asctime HTTP-dates omit the zone, but HTTP still defines them as GMT.
      timestamp = Date.parse(isHeader && !/GMT$/i.test(candidate) ? `${candidate} GMT` : candidate);
    }
    // Also reject finite numbers beyond Date's range before ISO formatting.
    return Number.isFinite(new Date(timestamp).getTime()) && timestamp > now ? timestamp : null;
  };

  for (let i = 0; i < rotatedModels.length; i++) {
    if (signal?.aborted) return errorResponse(499, "Request aborted");
    if (Number.isFinite(deadlineMs) && Date.now() >= deadlineMs) {
      return errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, "Request waiting budget exhausted before upstream dispatch");
    }
    const modelStr = rotatedModels[i];
    const maxEffort = memberEffortFor(memberEntries, modelStr);
    log.info("COMBO", `Trying model ${i + 1}/${rotatedModels.length}: ${modelStr}`);

    try {
      const result = await handleSingleModel(body, modelStr, {
        comboPath: nextPath,
        hasFallback: hasFallback || i < rotatedModels.length - 1,
        // Everything this attempt could still fall back to, innermost first, so
        // the leaf can tell whether skipping ahead reaches different capacity.
        fallbackModels: [...rotatedModels.slice(i + 1), ...(hasFallback ? fallbackModels : [])],
        maxEffort,
      });
      
      // Success (2xx) - return response
      if (result.ok) {
        log.info("COMBO", `Model ${modelStr} succeeded`);
        return result;
      }

      // Return the typed rejection intact when this branch is exhausted, including
      // across nested combos. Ordinary client 400s never opt into this fallback.
      if (result[Symbol.for(ANTIGRAVITY_REQUEST_REFUSAL)] && i === rotatedModels.length - 1) return result;

      // Extract error info from response
      let errorText = result.statusText || "";
      let retryAfter = null;
      try {
        const errorBody = await result.clone().json();
        errorText = errorBody?.error?.message || errorBody?.error || errorBody?.message || errorText;
        retryAfter = errorBody?.retryAfter || null;
      } catch {
        // Ignore JSON parse errors
      }

      // Read the header even when the body is not JSON (including nested combo
      // unavailableResponse wrappers, which expose the hint only in the header).
      for (const timestamp of [
        retryAfterTimestamp(result.headers.get("Retry-After"), true),
        retryAfterTimestamp(retryAfter),
      ]) {
        if (timestamp !== null) retryAfterHints.push(timestamp);
      }

      // Normalize error text to string (Worker-safe)
      if (typeof errorText !== "string") {
        try { errorText = JSON.stringify(errorText); } catch { errorText = String(errorText); }
      }

      // Check if should fallback to next model
      const { shouldFallback } = checkFallbackError(result.status, errorText);

      if (!shouldFallback && !result[Symbol.for(ANTIGRAVITY_REQUEST_REFUSAL)]) {
        log.warn("COMBO", `Model ${modelStr} failed (no fallback)`, { status: result.status });
        return result;
      }

      // Account/model cooldown belongs to the failed upstream. An independent
      // fallback should not spend its request budget waiting for that cooldown.

      // Fallback to next model
      lastError = errorText || String(result.status);
      if (!lastStatus) lastStatus = result.status;
      log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });
    } catch (error) {
      // Catch unexpected exceptions to ensure fallback continues
      lastError = error.message || String(error);
      if (!lastStatus) lastStatus = 500;
      log.warn("COMBO", `Model ${modelStr} threw error, trying next`, { error: lastError });
    }
  }

  // All models failed
  // Use 503 (Service Unavailable) rather than 406 (Not Acceptable) — 406 implies
  // the request itself is invalid, but here the providers are simply unavailable
  // or have no active credentials. 503 is more accurate and retryable by clients.
  const allDisabled = lastError && lastError.toLowerCase().includes("no credentials");
  const status = allDisabled ? 503 : (lastStatus || 503);
  const msg = lastError || "All combo models unavailable";

  // A previously valid hint may have expired while another member was tried.
  const futureRetryAfterHints = retryAfterHints.filter((timestamp) => timestamp > Date.now());
  if (futureRetryAfterHints.length > 0) {
    const earliestRetryAfter = new Date(Math.min(...futureRetryAfterHints)).toISOString();
    const retryHuman = formatRetryAfter(earliestRetryAfter);
    log.warn("COMBO", `All models failed | ${msg} (${retryHuman})`);
    return unavailableResponse(status, msg, earliestRetryAfter, retryHuman);
  }

  log.warn("COMBO", `All models failed | ${msg}`);
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Extract assistant text from a non-stream completion across formats
 * (OpenAI chat, Claude messages, Gemini, OpenAI Responses). Returns "" if none.
 * Panel responses are already translated to the client format by chatCore, so the
 * leaf content→string step reuses the translator's own extractTextContent.
 */
function extractPanelText(json) {
  if (!json || typeof json !== "object") return "";

  // OpenAI chat completion
  const choice = json.choices?.[0];
  if (choice) {
    const msg = choice.message ?? choice.delta ?? {};
    const t = extractTextContent(msg.content);
    if (t.trim()) return t;
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text;
  }

  // Claude messages (text blocks share OpenAI's {type:"text"} shape)
  const claudeText = extractTextContent(json.content);
  if (claudeText.trim()) return claudeText;

  // Gemini (parts carry .text without a type discriminator)
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => p?.text || "").join("");
    if (t.trim()) return t;
  }

  // OpenAI Responses API
  if (Array.isArray(json.output)) {
    const t = json.output
      .flatMap((o) => (Array.isArray(o.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
    if (t.trim()) return t;
  }

  return "";
}

/**
 * Append a synthesized user turn to whichever message array the request format uses.
 * Preserves the original conversation + system prompt so the judge has full context.
 */
function appendUserTurn(body, text) {
  const next = { ...body };
  if (Array.isArray(body.messages)) {
    next.messages = [...body.messages, { role: "user", content: text }];
  } else if (Array.isArray(body.input)) {
    next.input = [...body.input, { role: "user", content: text }];
  } else if (Array.isArray(body.contents)) {
    next.contents = [...body.contents, { role: "user", parts: [{ text }] }];
  } else {
    next.messages = [{ role: "user", content: text }];
  }
  return next;
}

/**
 * Build the judge directive. Per OpenRouter's Fusion design, the judge does NOT
 * merge — it analyzes (consensus / contradictions / partial coverage / unique
 * insights / blind spots) then writes one answer grounded in that analysis.
 * ~3/4 of fusion's quality lift comes from this synthesis step.
 *
 * Sources are anonymized ("Source N") so the judge weighs substance, not the
 * reputation of a model brand.
 */
function buildJudgePrompt(answers) {
  const panel = answers
    .map((a, i) => `[Source ${i + 1}]\n${a.text}`)
    .join("\n\n");

  return [
    `You are the JUDGE in a model-fusion panel. ${answers.length} expert models independently answered the user's most recent request. Their responses are below, anonymized by source.`,
    "",
    "Do NOT mention that multiple models were used, and do NOT refer to the sources. Produce ONE authoritative final answer addressed directly to the user.",
    "",
    "First, internally analyze the panel along these dimensions: consensus (points most sources agree on — treat as higher-confidence), contradictions (where they disagree — resolve with your own judgment), partial coverage, unique insights only one source surfaced, and blind spots every source missed. Then write the best possible final answer grounded in that analysis — more complete and correct than any single response, with no filler.",
    "",
    "=== PANEL RESPONSES ===",
    panel,
    "=== END PANEL RESPONSES ===",
    "",
    "Now write the final answer to the user's original request.",
  ].join("\n");
}

// Fusion tuning. Overridable per-combo via settings.comboStrategies[name].
const FUSION_DEFAULTS = {
  minPanel: 2,             // answers needed before stragglers get a grace window
  stragglerGraceMs: 8000,  // wait this long for laggards once quorum is reached
  panelHardTimeoutMs: 90000, // absolute cap so one hung model can't stall forever
};

/**
 * Release a panel response fusion decided not to answer from.
 *
 * A panel call owns an account routing lease until its body is drained or
 * cancelled (see withRouteLease in src/sse/services/routeLease.js). Fusion
 * abandons stragglers, timeouts and non-2xx panels by design — if such a body
 * is merely dropped, the lease is never released, armRenewal() keeps renewing
 * it every lease window, and the panel account reads as pinned at its
 * concurrency cap with no traffic to show for it. Cancelling the body returns
 * the slot. Fail-open: accounting must never mask a fusion result.
 */
function cancelAbandonedResponse(result) {
  const body = result?.body;
  if (!body || typeof body.cancel !== "function") return;
  Promise.resolve(body.cancel()).catch(() => {});
}

// Resolve a Response (or {__error}) within ms. A panel that lands after the
// deadline is abandoned: its body still holds a lease, so release it on arrival
// instead of leaving it to be renewed forever.
function withTimeout(promise, ms) {
  let timedOut = false;
  return new Promise((resolve) => {
    const t = setTimeout(() => { timedOut = true; resolve({ __timeout: true }); }, ms);
    Promise.resolve(promise)
      .then((v) => {
        clearTimeout(t);
        if (timedOut) { cancelAbandonedResponse(v); return; }
        resolve(v);
      })
      .catch((e) => { clearTimeout(t); if (!timedOut) resolve({ __error: e }); });
  });
}

/**
 * Collect panel responses with quorum-grace: as soon as `minPanel` calls succeed,
 * start a short grace timer for the rest, then proceed with whatever arrived. This
 * caps the straggler penalty (the slowest model otherwise dominates wall time) while
 * still preferring a full panel when everyone is fast. Bounded by a hard timeout.
 * Returns a sparse array aligned to `calls` (undefined = not yet / dropped).
 *
 * A panel that lands after `finish()` was decided no longer contributes, so its
 * body is cancelled on arrival — otherwise its account lease is stranded (see
 * cancelAbandonedResponse).
 */
function collectPanel(calls, { minPanel, stragglerGraceMs, panelHardTimeoutMs }) {
  return new Promise((resolve) => {
    const out = new Array(calls.length);
    let settled = 0;
    let ok = 0;
    let finished = false;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(out);
    };
    const hardTimer = setTimeout(finish, panelHardTimeoutMs);
    calls.forEach((p, i) => {
      Promise.resolve(p)
        .then((v) => {
          if (finished) { cancelAbandonedResponse(v); return; }
          out[i] = v;
        })
        .catch((e) => { if (!finished) out[i] = { __error: e }; })
        .finally(() => {
          settled++;
          if (out[i] && out[i].ok) ok++;
          if (settled === calls.length) return finish();
          if (ok >= minPanel && !graceTimer) graceTimer = setTimeout(finish, stragglerGraceMs);
        });
    });
  });
}

/**
 * Handle a fusion combo: fan the prompt out to every panel model in parallel,
 * then a judge model synthesizes one final answer from all panel responses.
 *
 * Panel calls are forced non-streaming with tools stripped (the judge needs
 * complete prose to synthesize). The judge call keeps the client's original
 * stream flag + tools, so streaming and downstream tool use still work.
 *
 * Speed: quorum-grace collection caps the straggler penalty. Quality: the judge
 * runs the consensus/contradiction/blind-spot analysis before writing.
 *
 * Degrades gracefully: 0 panel answers -> 503, exactly 1 -> return it directly.
 *
 * @param {Object} options
 * @param {Object} options.body - Request body (client format)
 * @param {string[]} options.models - Panel model strings
 * @param {Function} options.handleSingleModel - (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger
 * @param {string} [options.comboName] - Combo name (logging)
 * @param {string} [options.judgeModel] - Judge model; falls back to panel[0]
 * @param {Object} [options.tuning] - Override FUSION_DEFAULTS (minPanel, grace, timeout)
 * @returns {Promise<Response>}
 */
export async function handleFusionChat({ body, models, handleSingleModel, log, comboName, judgeModel, tuning }) {
  const panel = Array.isArray(models) ? models.filter(Boolean) : [];
  if (panel.length === 0) {
    return new Response(
      JSON.stringify({ error: { message: "Fusion combo has no available models" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }

  // A single-model fusion has nothing to fuse — just answer directly.
  if (panel.length === 1) {
    return handleSingleModel(body, panel[0]);
  }

  const cfg = { ...FUSION_DEFAULTS, ...(tuning || {}) };
  const minPanel = Math.min(Math.max(2, cfg.minPanel), panel.length);
  const judge = judgeModel && judgeModel.trim() ? judgeModel.trim() : panel[0];
  log.info("FUSION", `Combo "${comboName}" | panel=${panel.length} [${panel.join(", ")}] | judge=${judge} | quorum=${minPanel}`);

  // 1. Fan out to the panel in parallel: non-streaming, tools stripped (we want prose).
  const { tools, tool_choice, stream_options, ...rest } = body;
  // Fusion runs panel models non-streaming; drop stream_options too, or providers
  // like DeepSeek reject it with "stream_options should be set along with stream = true".
  // See issue #3024.
  const panelBody = { ...rest, stream: false };

  // Flatten tool turns to prose so panel models keep context without emitting tool_calls.
  if (Array.isArray(panelBody.messages)) {
    panelBody.messages = flattenToolHistory(panelBody.messages);
  } else if (Array.isArray(panelBody.input)) {
    panelBody.input = flattenToolHistory(panelBody.input);
  }

  const t0 = Date.now();
  const calls = panel.map((m) => withTimeout(handleSingleModel(panelBody, m, true), cfg.panelHardTimeoutMs));
  const settled = await collectPanel(calls, { ...cfg, minPanel });
  log.info("FUSION", `fan-out collected in ${Date.now() - t0}ms`);

  // 2. Collect successful answers.
  const answers = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const model = panel[i];
    if (!res) { log.warn("FUSION", `Panel ${model} dropped (straggler/timeout)`); continue; }
    if (res.__timeout) { log.warn("FUSION", `Panel ${model} timed out`); continue; }
    if (res.__error) { log.warn("FUSION", `Panel ${model} threw`, { error: res.__error?.message || String(res.__error) }); continue; }
    if (!res.ok) {
      log.warn("FUSION", `Panel ${model} failed`, { status: res.status });
      // A skipped panel's body is never read, so its account lease would be
      // renewed forever; cancel it to release the slot.
      cancelAbandonedResponse(res);
      continue;
    }
    try {
      const json = await res.clone().json();
      const text = extractPanelText(json);
      if (text) {
        answers.push({ model, text });
        log.info("FUSION", `Panel ${model} ok (${text.length} chars)`);
      } else {
        log.warn("FUSION", `Panel ${model} returned empty content`);
      }
    } catch (e) {
      log.warn("FUSION", `Panel ${model} unparseable`, { error: e.message || String(e) });
    }
  }

  // 3. Degrade gracefully when the panel is too thin to fuse.
  if (answers.length === 0) {
    log.warn("FUSION", "All panel models failed");
    return new Response(
      JSON.stringify({ error: { message: "All fusion panel models failed" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }
  if (answers.length === 1) {
    log.info("FUSION", `Only ${answers[0].model} succeeded — answering directly (no fusion)`);
    return handleSingleModel(body, answers[0].model);
  }

  // 4. Judge analyzes + writes one final answer (streams to client if requested).
  const judgeBody = appendUserTurn(body, buildJudgePrompt(answers));
  log.info("FUSION", `Judging ${answers.length} answers with ${judge}`);
  return handleSingleModel(judgeBody, judge);
}
