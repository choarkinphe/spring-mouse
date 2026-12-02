import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import ModelQuotaDetails from "@/app/(dashboard)/dashboard/providers/components/ModelQuotaDetails.jsx";
import { groupModelReadings } from "@/app/(dashboard)/dashboard/providers/components/quotaSummary";
import { parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils";

const parse = (quotas) => parseQuotaData("antigravity", { quotas });

it("distinguishes pool windows from directory readings without assuming a plan", () => {
  expect(parse({ weekly: { pool: "", windowSeconds: 604800 } })[0].quotaSource).toBe("account-pool");
  expect(parse({ high: { displayName: "High", remainingPercentage: 100 } })[0].quotaSource).toBe("model-directory");
});

it("keeps readings behind two closed disclosures without claiming a family percentage", () => {
  const resetAt = new Date(Date.now() + 4 * 3600000).toISOString();
  const rows = parse({
    'hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', remainingPercentage: 75, resetAt },
    'hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', remainingPercentage: 0 },
    legacy: { displayName: 'Other', remainingPercentage: 100 },
    other: { displayName: 'Other', remainingPercentage: 100 },
  });
  expect(groupModelReadings(rows).map(g => g.readings.length)).toEqual([2, 1, 1]);
  const html = renderToStaticMarkup(React.createElement(ModelQuotaDetails, { quotas: rows }));
  expect(html).toContain('账号配额汇总不可用');
  expect(html).toContain('查看模型上报余量');
  expect(html).toContain('Gemini 4 Hydrogen');
  expect(html).toContain('2 个档位');
  expect(html.match(/<details\b/g)).toHaveLength(2);
  expect(html).not.toMatch(/<details[^>]*\bopen\b/);
  expect(html).not.toContain('progressbar');
  expect(html).toContain('余量 75%');
  expect(html).toContain('余量 0%');
  expect(html).toContain(resetAt);
});
