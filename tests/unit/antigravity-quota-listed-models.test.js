import { describe, expect, it, vi, beforeEach } from "vitest";

// Shape of a real fetchAvailableModels answer (2026-12-01): the account's own
// models are named in the picker lists, and none of the Claude 5.5 / Gemini 3.8
// ids existed when the local allowlist was written.
const quota = (remainingFraction, resetTime = "2026-12-01T13:46:43Z") => ({ remainingFraction, resetTime });
const directory = {
  agentModelSorts: [{
    displayName: "Recommended",
    groups: [{ modelIds: ["claude-opus-5-5-low", "claude-sonnet-5-5-low", "gpt-oss-120b-medium"] }],
  }],
  tieredModelIds: {
    flashLite: ["gemini-3.5-flash-lite"],
    flash: ["gemini-3.8-flash-tiered"],
    pro: ["gemini-3.8-flash-tiered"],
  },
  // The last two must not become rows: a second id for a name already shown, and a
  // model listed but not served to the account.
  imageGenerationModelIds: ["gemini-3.1-flash-image", "image-alias", "image-disabled"],
  tabModelIds: ["chat_20706"],
  models: {
    chat_20706: { isInternal: true, quotaInfo: { remainingFraction: 1 } },
    "image-alias": { displayName: "Gemini 3.1 Flash Image", quotaInfo: quota(1) },
    "image-disabled": { displayName: "Gemini 4 Neon", disabled: true, quotaInfo: quota(1) },
    tab_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
    "gemini-2.5-flash": { displayName: "Gemini 3.5 Flash Lite", quotaInfo: quota(1) },
    "gemini-3.1-flash-image": { displayName: "Gemini 3.1 Flash Image", quotaInfo: quota(1) },
    "gemini-3.5-flash-lite": { displayName: "Gemini 3.5 Flash Lite", quotaInfo: quota(0.9) },
    "gemini-3.8-flash-tiered": { quotaInfo: quota(0.5) },
    "gpt-oss-120b-medium": { displayName: "GPT-OSS 120B (Medium)", quotaInfo: quota(1) },
    "claude-sonnet-5-5-low": { displayName: "Claude Sonnet 5.5 (Low)", quotaInfo: quota(0.75) },
    "claude-opus-5-5-low": { displayName: "Claude Opus 5.5 (Low)", quotaInfo: quota(0.25) },
  },
};

const proxyAwareFetch = vi.fn(async (url) => ({
  ok: true,
  status: 200,
  json: async () => url.includes(":loadCodeAssist")
    ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } }
    : directory,
  text: async () => "{}",
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch,
}));

describe("Antigravity quota tracker: rows follow upstream's own model lists", () => {
  beforeEach(() => proxyAwareFetch.mockClear());

  it("shows the models upstream lists for the account, including ids the registry has never seen", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    const usage = await getAntigravityUsage("access-token", {});

    // Picker order, then tier slots, then image generators; the tiered id is listed
    // twice upstream (flash + pro) and must appear once. Aliases, tab models and
    // internal models are in `models` but in none of the lists.
    expect(Object.keys(usage.quotas)).toEqual([
      "claude-opus-5-5-low",
      "claude-sonnet-5-5-low",
      "gpt-oss-120b-medium",
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash-tiered",
      "gemini-3.1-flash-image",
    ]);
    expect(usage.quotas["claude-opus-5-5-low"]).toMatchObject({
      used: 750,
      total: 1000,
      remainingPercentage: 25,
      displayName: "Claude Opus 5.5 (Low)",
      order: 0,
    });
  });

  it("gives a readable name to an entry upstream returns without a displayName", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    const usage = await getAntigravityUsage("access-token", {});

    expect(usage.quotas["gemini-3.8-flash-tiered"].displayName).toBe("Gemini 3.8 Flash");
  });

  it("keeps upstream's order in the dashboard instead of ranking registry-known ids first", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    const { parseQuotaData } = await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");

    const rows = parseQuotaData("antigravity", await getAntigravityUsage("access-token", {}));

    expect(rows.map((row) => row.name)).toEqual([
      "Claude Opus 5.5 (Low)",
      "Claude Sonnet 5.5 (Low)",
      "GPT-OSS 120B (Medium)",
      "Gemini 3.5 Flash Lite",
      "Gemini 3.8 Flash",
      "Gemini 3.1 Flash Image",
    ]);
  });
});
