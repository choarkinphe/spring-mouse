import React from "react";
import { formatQuotaRemainingLabel, formatResetTime } from "../../usage/components/ProviderLimits/utils";
import { groupModelReadings } from "./quotaSummary";

function Reading({ quota, label }) {
  const reset = formatResetTime(quota.resetAt);
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1 text-xs">
      <span className="min-w-0 flex-1 text-text-main" title={quota.modelKey}>{label}</span>
      <span className="font-mono tabular-nums">{formatQuotaRemainingLabel(quota)}</span>
      {reset !== "-" && <time dateTime={quota.resetAt} title={quota.resetAt}>距重置 {reset}</time>}
    </div>
  );
}

export default function ModelQuotaDetails({ quotas }) {
  const groups = groupModelReadings(quotas);
  return (
    <div className="w-full max-w-[38rem] text-text-muted">
      <p className="text-xs font-medium text-text-main">账号配额汇总不可用</p>
      <details className="mt-1 text-xs">
        <summary className="w-fit cursor-pointer rounded-sm py-1 text-primary focus-visible:outline focus-visible:outline-2">查看模型上报余量</summary>
        <p className="mb-1 leading-relaxed">这些是模型目录的读数，不代表各模型有独立额度。</p>
        <div className="divide-y divide-border-subtle">
          {groups.map(({ key, name, readings }) => readings.length === 1 ? (
            <Reading key={key} quota={readings[0].quota} label={readings[0].quota.name} />
          ) : (
            <details key={key} className="py-1">
              <summary className="cursor-pointer rounded-sm py-1 text-text-main focus-visible:outline focus-visible:outline-2">{name} <span className="text-text-muted">（{readings.length} 个档位）</span></summary>
              <div className="pl-4">{readings.map(({ quota, label }) => <Reading key={quota.modelKey} quota={quota} label={label} />)}</div>
            </details>
          ))}
        </div>
      </details>
    </div>
  );
}
