import os from "os";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { cleanupProviderConnections, getSettings, updateSettings, getApiKeys } from "@/lib/localDb";
import { getMitmStatus, startMitm, loadEncryptedPassword, initDbHooks, restoreToolDNS, removeAllDNSEntriesSync } from "@/mitm/manager";
import { syncToJson as syncMitmAliasCache } from "@/lib/mitmAliasCache";
import { killAllBridges } from "@/lib/mcp/stdioSseBridge";
import { startCloudflareTunnelSupervisor, stopCloudflareTunnelSupervisor } from "@/shared/services/cloudflareTunnelSupervisor";
import { stopBackupSupervisor } from "@/lib/backup/supervisor";

// Inject correct paths and DB hooks into manager.js (CJS) from ESM context
(function bootstrapMitm() {
  if (!process.env.MITM_SERVER_PATH) {
    try {
      const thisFile = fileURLToPath(import.meta.url);
      const appSrc = dirname(dirname(thisFile));
      const candidate = join(appSrc, "mitm", "server.js");
      if (existsSync(candidate)) process.env.MITM_SERVER_PATH = candidate;
    } catch { /* ignore */ }
  }
  try { initDbHooks(getSettings, updateSettings); } catch { /* ignore */ }
})();

process.setMaxListeners(20);

// Defer heavy startup work so the first HTTP request (login → dashboard) isn't
// starved by DB cleanup, lsof/DNS probes and OAuth pings.
const STARTUP_DEFER_MS = 3000;

// Survive Next.js hot reload
const g = global.__appSingleton ??= {
  signalHandlersRegistered: false,
  mitmStartInProgress: false,
};

export async function initializeApp() {
  try {
    import("@/lib/redis/liveUsage.js")
      .then(({ startUsageCommitSubscriber }) => startUsageCommitSubscriber(async () => {
        const { notifyUsageCommitted } = await import("@/lib/db/repos/usageRepo.js");
        notifyUsageCommitted();
      }))
      .catch((e) => console.log("[UsageSubscriber] start failed:", e.message));

    // Register cleanup + exit-respawn callback immediately so signals and
    // unexpected cloudflared exits are handled even during the deferred window.
    if (!g.signalHandlersRegistered) {
      const cleanup = () => {
        try { removeAllDNSEntriesSync(); } catch { /* best effort */ }
        try { killAllBridges(); } catch { /* best effort */ }
        try { stopCloudflareTunnelSupervisor(); } catch { /* best effort */ }
        try { stopBackupSupervisor(); } catch { /* best effort */ }
        process.exit();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      process.on("exit", () => {
        try { removeAllDNSEntriesSync(); } catch { /* ignore */ }
        try { stopCloudflareTunnelSupervisor(); } catch { /* ignore */ }
        // litestream is a separate process, so it survives this one unless it is
        // explicitly signalled. A leftover replicator would keep writing while a
        // replacement starts, and two of them on one replica interleave LTX
        // files. `exit` handlers cannot await, so this only sends the signal —
        // the supervisor's next start adopts or replaces by PID.
        try { stopBackupSupervisor(); } catch { /* ignore */ }
      });
      g.signalHandlersRegistered = true;
    }

    // Start this immediately: when Docker has just been redeployed there may
    // be no public request yet to cause a page/layout import. The supervisor
    // keeps retries off the request path and does not block HTTP readiness.
    startCloudflareTunnelSupervisor();

    // Defer the remaining heavy work — nothing here blocks incoming requests.
    setTimeout(() => {
      runHeavyStartup().catch((e) => console.error("[InitApp] deferred startup failed:", e.message));
    }, STARTUP_DEFER_MS);
  } catch (error) {
    console.error("[InitApp] Error:", error);
  }
}

async function runHeavyStartup() {
  await cleanupProviderConnections();

  // Reconcile model rows whose channel was deleted before the delete routes
  // cascaded (or by an older build). Cheap, idempotent, and never blocks HTTP.
  try {
    const { purgeOrphanedModelRows } = await import("@/lib/db/modelCleanup");
    const swept = await purgeOrphanedModelRows();
    const total = swept.customModels + swept.modelAliases + swept.disabledModels;
    if (total > 0) {
      console.log(`[InitApp] purged orphaned model rows: ${total} (custom=${swept.customModels}, aliases=${swept.modelAliases}, disabled=${swept.disabledModels})`);
    }
  } catch (e) {
    console.log("[InitApp] orphan model purge failed:", e.message);
  }

  const settings = await getSettings();

  if (settings.mitmEnabled) {
    // Sync mitmAlias DB → JSON cache so standalone MITM server can read it.
    syncMitmAliasCache().catch(() => {});
    autoStartMitm(settings);
  }

  import("@/shared/services/apiKeyQuotaResetScheduler.js")
    .then(({ startApiKeyQuotaResetScheduler }) => startApiKeyQuotaResetScheduler())
    .catch((e) => console.log("[ApiKeyQuotaReset] scheduler start failed:", e.message));

  if (hasQuotaAutoPingEnabled(settings)) {
    import("@/shared/services/quotaAutoPing")
      .then(({ startQuotaAutoPing }) => startQuotaAutoPing())
      .catch((e) => console.log("[AutoPing] scheduler start failed:", e.message));
  }

  // Proactive OAuth token refresh (e.g. grok-cli ~6h TTL). Module is idempotent
  // and also started from custom-server.js when that entry is used.
  import("@/sse/services/backgroundTokenRefresh.js")
    .then(({ startBackgroundTokenRefresh }) => startBackgroundTokenRefresh())
    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));

  // The Antigravity release our requests name. Google lists models by it, so it
  // is kept current from the app's update manifest; requests never wait on it.
  import("open-sse/services/antigravityVersion.js")
    .then(({ startAntigravityVersionRefresh }) => startAntigravityVersionRefresh())
    .catch((e) => console.log("[AntigravityVersion] refresh start failed:", e.message));

  // Per-account opt-in; daily markers survive restarts and token refreshes.
  import("@/shared/services/codebuddyAutoCheckin.js")
    .then(({ startCodeBuddyAutoCheckin }) => startCodeBuddyAutoCheckin())
    .catch(() => console.log("[CodeBuddyCheckin] scheduler start failed"));

  // Spend Codex reset credits shortly before they expire instead of losing them.
  import("@/shared/services/codexResetCreditAutoRedeem.js")
    .then(({ startCodexResetCreditAutoRedeem }) => startCodexResetCreditAutoRedeem())
    .catch((e) => console.log("[CodexResetCredit] scheduler start failed:", e.message));

  // Periodic pricing refresh. Opt-in via settings; the call is a no-op when the
  // setting is off, so it is safe to register unconditionally here.
  import("@/shared/services/pricingAutoSync.js")
    .then(({ startPricingAutoSync }) => startPricingAutoSync(settings))
    .catch((e) => console.log("[PricingAutoSync] scheduler start failed:", e.message));

  // Keep the daily rollup current so the dashboard's day-aligned ranges read the
  // fast path. The Docker writer already does this; outside Docker (CLI /
  // standalone) nothing did, so every range switch paid the full raw scan. The
  // maintainer stands down while a live writer heartbeat is present.
  import("@/lib/db/rollupMaintainer.js")
    .then(({ startRollupMaintainer }) => startRollupMaintainer())
    .catch((e) => console.log("[RollupMaintainer] start failed:", e.message));

  // Off-host database replication. Opt-in via settings; a no-op when disabled,
  // so registering unconditionally is safe. Started here (rather than only from
  // the settings PATCH) so replication resumes by itself after a restart
  // instead of waiting for someone to open the settings page.
  import("@/lib/backup/supervisor.js")
    .then(({ startBackupSupervisor }) => startBackupSupervisor())
    .catch((e) => console.log("[Backup] supervisor start failed:", e.message));
}

function hasQuotaAutoPingEnabled(settings) {
  return [settings?.claudeAutoPing, settings?.codexAutoPing]
    .some((config) => Object.values(config?.connections || {}).some(Boolean));
}

async function autoStartMitm(settings) {
  if (g.mitmStartInProgress) return;
  g.mitmStartInProgress = true;
  try {
    if (!settings.mitmEnabled) return;
    const mitmStatus = await getMitmStatus();
    if (mitmStatus.running) return;

    const password = await loadEncryptedPassword();
    if (!password && process.platform !== "win32") {
      console.log("[InitApp] MITM was enabled but no saved password found, skipping auto-start");
      return;
    }

    const keys = await getApiKeys();
    const activeKey = keys.find(k => k.isActive !== false);

    console.log("[InitApp] MITM was enabled, auto-starting...");
    await startMitm(activeKey?.key || "sk_spring_mouse", password);
    console.log("[InitApp] MITM auto-started");
    try {
      await restoreToolDNS(password);
      console.log("[InitApp] DNS restored from saved state");
    } catch (e) {
      console.log("[InitApp] DNS restore failed:", e.message);
    }
  } catch (err) {
    console.log("[InitApp] MITM auto-start failed:", err.message);
  } finally {
    g.mitmStartInProgress = false;
  }
}

export default initializeApp;
