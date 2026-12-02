import { beforeEach, describe, expect, it, vi } from "vitest";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { parseQuotaData, formatQuotaRemainingLabel } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const base = "https://magpie.example/nested";
const connection = { provider: "openai-compatible-magpie-chat-test", apiKey: "gateway-test-key", providerSpecificData: { baseUrl: base } };
const proxy = { strictProxy: true };
const usage = () => getUsageForProvider(connection, proxy);
const reply = (body) => proxyAwareFetch.mockResolvedValueOnce(Response.json(body));
const access = (path) => [`${base}/v1/magpie/${path}`, expect.objectContaining({
  method: "GET", redirect: "manual", signal: expect.any(AbortSignal),
  headers: { Authorization: `Bearer ${connection.apiKey}`, Accept: "application/json" },
}), proxy];

beforeEach(() => proxyAwareFetch.mockReset());

describe("Magpie v0.1.5342 gateway usage", () => {
  it("shows each scoped budget once, including shared issuer limits, through the existing quota parser", async () => {
    const reset = "2026-12-03T00:00:00Z";
    const daily = { period: "day", reset, tokens: 130, tokenLimit: 100, cost: 0, costLimit: 3.5, calls: 4, reserved: 17 };
    reply({ limited: true, limit: daily, limits: [daily, { period: "hours", hours: 5, models: ["provider/*"], tokens: 0, tokenLimit: 20 }],
      issuerLimits: [{ period: "total", reset: "2126-01-01T00:00:00Z", cost: 5, costLimit: 10 }] });
    const result = await usage();
    expect(proxyAwareFetch.mock.calls).toEqual([access("limit")]);
    expect(result.message).toBeUndefined();
    const rows = parseQuotaData(connection.provider, result);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: expect.stringContaining("day"), used: 130, total: 100, unit: "tokens", resetAt: reset }),
      expect.objectContaining({ used: 0, total: 3.5, unit: "USD" }),
      expect.objectContaining({ name: expect.stringContaining("5 hours · provider/*"), used: 0, total: 20 }),
      expect.objectContaining({ name: expect.stringContaining("Shared issuer"), used: 5, total: 10, resetAt: null }),
    ]));
    expect(formatQuotaRemainingLabel(rows.find(r => r.total === 100))).toContain("0 tokens");
  });

  it("accepts the binding limit alone and removes an unknown account reset", async () => {
    reply({ limited: true, limit: { period: "account", accountWindow: "Weekly", resetUnknown: true, reset: "0001-01-01T00:00:00Z", tokenLimit: 5, tokens: 3 } });
    const result = await usage();
    expect(Object.values(result.quotas)).toEqual([{ used: 3, total: 5, unit: "tokens", resetAt: null }]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("does not mark a key with only an inherited budget as unlimited", async () => {
    reply({ limited: false, issuerLimits: [{ period: "month", costLimit: 10, cost: 9 }] });
    const result = await usage();
    expect(Object.keys(result.quotas)).toEqual([expect.stringContaining("Shared issuer")]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it.each([{ limited: false }, { limited: false, heldTo: ["models"], quotas: true }, { limited: false, full: true, heldTo: ["accounts"] }])("does not request a summary without unambiguous full access: %j", async data => {
    reply(data);
    const result = await usage();
    expect(Object.values(result.quotas)).toEqual([{ total: 0, unlimited: true }]);
    expect(result.message).toMatch(/no token or spending budget/i);
    expect(proxyAwareFetch.mock.calls).toEqual([access("limit")]);
  });

  it("summarizes only gateway-wide aggregate fields on full access, never as key spend", async () => {
    reply({ limited: false, full: true });
    reply({ period: "today", calls: 13, input: 100, output: 20, cache_read: 33, cost: 0.75, unpriced: 1,
      accounts: [{ name: "hidden-account-name" }], callerKeys: [{ name: "hidden-key-name" }] });
    const result = await usage();
    expect(proxyAwareFetch.mock.calls).toEqual([access("limit"), access("usage?period=today")]);
    expect(result.message).toContain("Gateway-wide today (all keys): 13 requests, 120 input/output tokens, 0.75 USD priced cost, 1 unpriced requests.");
    expect(Object.values(result.quotas)[0]).not.toHaveProperty("used");
    expect(JSON.stringify(result)).not.toContain("hidden-");
  });

  it.each([new Response(null, { status: 403 }), Response.json({ period: "7d", calls: 999 }), Response.json({period: "today"})])("keeps known budget status if optional daily totals are unavailable", async res => {
    reply({ limited: false, full: true });
    proxyAwareFetch.mockResolvedValueOnce(res);
    const result = await usage();
    expect(result.message).toMatch(/gateway-wide usage today is unavailable/i);
    expect(result.message).not.toMatch(/\d+ requests/);
    expect(result.error).toBeUndefined();
    expect(Object.values(result.quotas)[0].unlimited).toBe(true);
  });

  it.each([{}, { full: true }, { limited: "false" }, { limited: true }, { limited: true, limit: { tokenLimit: 100, tokens: null, cost: 0 } }, { limited: false, issuerLimits: [{}] }])("does not manufacture an empty or unlimited quota for unknown data: %j", async body => {
    reply(body);
    const result = await usage();
    expect(result.quotas).toBeUndefined();
    expect(result.message).toMatch(/did not report/);
    expect(result.error).toBeUndefined();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it.each([302, 401, 403, 500])("reports HTTP %d without echoing the upstream body or following redirects", async status => {
    proxyAwareFetch.mockResolvedValueOnce(new Response(connection.apiKey, { status, headers: { Location: "https://elsewhere.example/" } }));
    const result = await usage();
    expect(result.error).toContain(String(status));
    expect(result.quotas).toBeUndefined();
    expect(result.message).toBe(result.error);
    expect(result.message).not.toContain(connection.apiKey);
    expect(proxyAwareFetch.mock.calls).toEqual([access("limit")]);
  });

  it("keeps transport and JSON failures distinct from unknown quota", async () => {
    proxyAwareFetch.mockRejectedValueOnce(new Error(connection.apiKey));
    expect((await usage()).error).toBe("Could not reach the Magpie gateway.");
    proxyAwareFetch.mockResolvedValueOnce(new Response("not json"));
    expect((await usage()).error).toMatch(/JSON/);
  });

  it("never sends credentials on invalid configuration or another compatible node", async () => {
    expect((await getUsageForProvider({ ...connection, apiKey: " ", accessToken: "not-a-gateway-key" })).error).toMatch(/key is missing/);
    expect((await getUsageForProvider({ ...connection, providerSpecificData: { baseUrl: "not a URL" } })).error).toMatch(/URL/);
    expect((await getUsageForProvider({ ...connection, provider: "openai-compatible-chat-test" })).message).toMatch(/not implemented/);
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });
});
