import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyAwareFetch = vi.fn(async (url) => ({
  ok: true,
  status: 200,
  json: async () => url.includes(":loadCodeAssist")
    ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } }
    : { models: {} },
  text: async () => "{}",
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch,
}));

describe("Antigravity usage headers", () => {
  beforeEach(() => proxyAwareFetch.mockClear());

  it("sends the app's own user agent and none of the extra client headers", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    const { antigravityUserAgent } = await import("../../open-sse/providers/shared.js");

    await getAntigravityUsage("access-token", {});

    // loadCodeAssist, the pool summary (empty here), then the per-model listing.
    expect(proxyAwareFetch).toHaveBeenCalledTimes(3);
    for (const [, options] of proxyAwareFetch.mock.calls) {
      expect(options.headers["User-Agent"]).toBe(antigravityUserAgent());
      // The app sends neither; they marked our requests as coming from elsewhere.
      expect(options.headers).not.toHaveProperty("X-Client-Name");
      expect(options.headers).not.toHaveProperty("X-Client-Version");
      expect(options.headers).not.toHaveProperty("x-request-source");
    }
  });

  it("asks about the account the way the app does, and reads the rest on the chat host", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    await getAntigravityUsage("access-token", {});

    const [load, summary, models] = proxyAwareFetch.mock.calls;
    expect(load[0]).toBe("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
    expect(JSON.parse(load[1].body)).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect(summary[0]).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    expect(models[0]).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
    expect(JSON.parse(summary[1].body)).toEqual({ project: "project-1" });
  });
});
