import { EFFORT_LEVELS, budgetToLevel } from "../translator/concerns/thinking.js";
import { extractThinking, parseSuffix } from "../translator/concerns/thinkingUnified.js";

const LEVELS = ["none", ...EFFORT_LEVELS];
const ALIASES = { "extra-low": "minimal", "extra-high": "xhigh", off: "none" };
const normalizeLevel = (value) => {
  const level = value.toLowerCase().replace(/\s+/g, "-");
  return Object.hasOwn(ALIASES, level) ? ALIASES[level] : level;
};
const LEVEL_SUFFIX = /-(extra-low|extra-high|minimal|low|medium|high|xhigh|max)$/i;
const LABEL_SUFFIX = /\s+\((extra low|extra high|extra-low|extra-high|minimal|low|medium|high|xhigh|max)\)$/i;

// Like magpie, group siblings by wire ID, not by display name. The label
// can name a different effort than the suffix (e.g. Low labeled Medium).
export function groupAntigravityModels(models) {
  const families = new Map();
  for (const model of models) {
    if ((model.kind || model.type || "llm") !== "llm") continue;
    const suffix = LEVEL_SUFFIX.exec(model.id);
    const base = suffix ? model.id.slice(0, suffix.index) : model.id;
    if (!base) continue;
    if (!families.has(base)) families.set(base, []);
    families.get(base).push({ model, level: suffix && normalizeLevel(suffix[1]) });
  }
  const grouped = new Map();
  const folded = new Map();
  for (const [id, variants] of families) {
    if (variants.length < 2 || !variants.some((v) => v.level)) continue;
    const labels = variants.map(({ model }) => LABEL_SUFFIX.exec(model.name));
    const namedLevels = labels.map((label) => label && normalizeLevel(label[1])).filter(Boolean);
    const useLabels = namedLevels.length === variants.filter((v) => v.level).length && new Set(namedLevels).size === namedLevels.length;
    const byLevel = new Map();
    variants.forEach(({ model, level }, i) => {
      if (!level) return;
      const key = useLabels && labels[i] ? normalizeLevel(labels[i][1]) : level;
      byLevel.set(key, model);
    });
    const thinkingLevels = LEVELS.filter((level) => byLevel.has(level));
    const native = variants.find((v) => !v.level)?.model;
    const defaultModel = native || byLevel.get("high") || byLevel.get(thinkingLevels.at(-1));
    grouped.set(id, {
      id, name: defaultModel.name.replace(LABEL_SUFFIX, ""), thinkingLevels,
      antigravityVariants: {
        default: defaultModel.id,
        levels: Object.fromEntries(thinkingLevels.map((level) => [level, byLevel.get(level).id])),
      },
    });
    for (const { model } of variants) folded.set(model.id, id);
  }
  const emitted = new Set();
  return models.flatMap((model) => {
    const base = folded.get(model.id);
    if (!base) return [model];
    if (emitted.has(base)) return [];
    emitted.add(base);
    return [grouped.get(base)];
  });
}

export function getAntigravityEffort(model, body, providerMode) {
  const intent = parseSuffix(model).override || extractThinking(body);
  if (!intent) {
    if (!providerMode || providerMode === "auto") return null;
    return providerMode === "on" ? "medium" : normalizeLevel(providerMode);
  }
  if (intent.mode === "auto") return null;
  if (intent.mode === "none") return "none";
  return intent.mode === "budget" ? budgetToLevel(intent.budget) || "none" : normalizeLevel(intent.level);
}

// Rank the levels advertised across accounts before choosing one, so an account
// with only a lower preset cannot preempt an exact match on another account.
export function nearestAntigravityEffort(effort, offered, maxEffort) {
  const target = LEVELS.indexOf(effort);
  if (target < 0 || effort === "none") return effort;
  const cap = LEVELS.indexOf(maxEffort);
  const levels = LEVELS.filter((level, i) => level !== "none" && offered.has(level) && (cap < 0 || i <= cap));
  return levels.reduce((best, level) => !best || Math.abs(LEVELS.indexOf(level) - target) <= Math.abs(LEVELS.indexOf(best) - target) ? level : best, null) || effort;
}

// Account selection must serve the chosen level exactly; never guess a wire ID.
export function selectAntigravityVariant(variants, effort, maxEffort) {
  if (!variants) return null;
  const ceiling = LEVELS.indexOf(maxEffort);
  const withinCeiling = (level) => ceiling < 0 || LEVELS.indexOf(level) <= ceiling;
  if (effort && withinCeiling(effort)) return Object.hasOwn(variants.levels, effort) ? variants.levels[effort] : null;
  if (!effort && (ceiling < 0 || Object.entries(variants.levels).some(([level, id]) => id === variants.default && withinCeiling(level)))) {
    return variants.default;
  }
  return variants.levels[LEVELS.findLast((level) => withinCeiling(level) && Object.hasOwn(variants.levels, level))] || null;
}

// Gemini 3+ uses enumerated levels. A non-Flash v3 model lacks medium;
// only an actual xhigh preset is sent as xhigh (not an arbitrary high budget).
export function antigravityThinkingConfig(model, at) {
  const generation = Number(/^gemini-(\d+)/.exec(model)?.[1]);
  if (!at || !(generation >= 3 || model.startsWith("gemini-pro-agent"))) return null;
  const flash = model.includes("flash");
  const thinkingLevel = at === "minimal" ? (flash ? "minimal" : "low")
    : at === "none" ? "low" : at === "medium" && !(flash || generation > 3) ? "high"
    : at === "max" ? "high" : at;
  return { includeThoughts: true, thinkingLevel };
}
