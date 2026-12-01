import { describe, expect, it, vi, beforeEach } from "vitest";

// Shape of a real retrieveUserQuotaSummary answer (2026-12-01, client 2.36.0):
// the limits belong to model groups, each with a weekly and a 5-hour bucket.
const summary = {
  description: "Within each group, models share a weekly limit and a 5-hour limit.",
  groups: [
    {
      displayName: "Gemini Models",
      description: "Models within this group: Gemini Flash, Gemini Pro",
      buckets: [
        { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-12-08T09:18:04Z", remainingFraction: 0.9 },
        { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: "2026-12-01T14:18:04Z", remainingFraction: 0.5 },
      ],
    },
    {
      displayName: "Claude and GPT models",
      description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
      buckets: [
        { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-12-08T09:18:04Z", remainingFraction: 0.75 },
        { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: "2026-12-01T14:18:04Z", remainingFraction: 0.25 },
      ],
    },
  ],
};

const directory = {
  agentModelSorts: [{ groups: [{ modelIds: ["claude-opus-4-6-thinking"] }] }],
  models: {
    "claude-opus-4-6-thinking": {
      displayName: "Claude Opus 4.6 (Thinking)",
      quotaInfo: { remainingFraction: 1, resetTime: "2026-12-08T09:18:10Z" },
    },
  },
};

let summaryResponse;
const proxyAwareFetch = vi.fn(async (url) => {
  if (url.includes(":loadCodeAssist")) {
    return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: "project-1", currentTier: { name: "Antigravity" } }) };
  }
  if (url.includes(":retrieveUserQuotaSummary")) return summaryResponse();
  return { ok: true, status: 200, json: async () => directory };
});

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch,
}));

const calledUrls = () => proxyAwareFetch.mock.calls.map(([url]) => url.split(":").pop());

describe("Antigravity quota tracker: shared allowance pools", () => {
  beforeEach(() => {
    proxyAwareFetch.mockClear();
    summaryResponse = () => ({ ok: true, status: 200, json: async () => summary });
  });

  it("reports each pool's 5-hour and weekly window instead of one row per model", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    const usage = await getAntigravityUsage("access-token", {});

    // Pool order as upstream gives it; within a pool the shorter window first.
    expect(Object.keys(usage.quotas)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    expect(usage.quotas["3p-5h"]).toMatchObject({
      used: 750,
      total: 1000,
      remainingPercentage: 25,
      pool: "Claude and GPT models",
      poolDescription: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
      windowSeconds: 18000,
    });
    expect(usage.quotas["3p-weekly"]).toMatchObject({ remainingPercentage: 75, windowSeconds: 604800 });
    expect(usage.quotas["3p-weekly"]).not.toHaveProperty("poolDescription");
    expect(usage.plan).toBe("Antigravity");
    // The pools answer the question; the per-model listing is not read as well.
    expect(calledUrls()).toEqual(["loadCodeAssist", "retrieveUserQuotaSummary"]);
  });

  it("asks for the summary as the app does, for the account's project", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    const { antigravityUserAgent } = await import("../../open-sse/providers/shared.js");

    await getAntigravityUsage("access-token", {});

    const [, options] = proxyAwareFetch.mock.calls.find(([url]) => url.includes(":retrieveUserQuotaSummary"));
    expect(options.headers["User-Agent"]).toBe(antigravityUserAgent());
    expect(JSON.parse(options.body)).toEqual({ project: "project-1" });
  });

  it("names the plan the account pays for, not the product tier every account is on", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cloudaicompanionProject: { id: "project-1" },
        currentTier: { id: "standard-tier", name: "Antigravity" },
        paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
      }),
    }));

    const usage = await getAntigravityUsage("access-token", {});

    expect(usage.plan).toBe("Google AI Pro");
    const [, options] = proxyAwareFetch.mock.calls.find(([url]) => url.includes(":retrieveUserQuotaSummary"));
    expect(JSON.parse(options.body)).toEqual({ project: "project-1" });
  });

  it("names the rows by pool and window in the dashboard", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    const { parseQuotaData } = await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");

    const rows = parseQuotaData("antigravity", await getAntigravityUsage("access-token", {}));

    expect(rows.map((row) => row.name)).toEqual([
      "Gemini · 5 小时额度",
      "Gemini · 周额度",
      "Claude and GPT · 5 小时额度",
      "Claude and GPT · 周额度",
    ]);
    expect(rows.map((row) => row.description)).toEqual([
      "包含：Gemini Flash, Gemini Pro",
      undefined,
      "包含：Claude Opus, Claude Sonnet, GPT-OSS",
      undefined,
    ]);
    expect(rows.map((row) => row.modelKey)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
  });

  it.each([
    ["refuses the account (403, no licensed tier)", () => ({ ok: false, status: 403, json: async () => ({}) })],
    ["returns no groups", () => ({ ok: true, status: 200, json: async () => ({}) })],
    ["cannot be reached", () => { throw new Error("network down"); }],
  ])("falls back to the per-model listing when the summary %s", async (_label, respond) => {
    summaryResponse = respond;
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    const usage = await getAntigravityUsage("access-token", {});

    expect(Object.keys(usage.quotas)).toEqual(["claude-opus-4-6-thinking"]);
    expect(usage.quotas["claude-opus-4-6-thinking"]).toMatchObject({
      remainingPercentage: 100,
      displayName: "Claude Opus 4.6 (Thinking)",
    });
  });
});
