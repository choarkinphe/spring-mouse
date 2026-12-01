/**
 * The Antigravity release our requests say they come from.
 *
 * Google lists and serves models by client release, so a pinned version rots
 * silently: no error, just an older and shorter catalog. The app's own update
 * manifest names the current release. It is read by a background timer only,
 * never on a request: a caller always gets the last known value at once.
 */

import { ANTIGRAVITY_VERSION_MANIFEST_URL, setAntigravityVersion } from "../providers/shared.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
// A manifest that could not be read is asked again soon, not after a full TTL.
const VERSION_RETRY_MS = 5 * 60 * 1000;
const VERSION_TIMEOUT_MS = 8000;
const MANIFEST_MAX_BYTES = 64 * 1024;

/** The `version:` line of an electron-builder manifest, or "" when it has none. */
export function parseManifestVersion(text) {
  for (const line of String(text ?? "").slice(0, MANIFEST_MAX_BYTES).split(/\r?\n/)) {
    if (!line.startsWith("version:")) continue;
    return line.slice("version:".length).trim().replace(/^['"]+|['"]+$/g, "");
  }
  return "";
}

/** One read of the manifest. Resolves true when it named a usable release; never throws. */
export async function refreshAntigravityVersion() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERSION_TIMEOUT_MS);
  try {
    const response = await proxyAwareFetch(ANTIGRAVITY_VERSION_MANIFEST_URL, {
      // What the app's own updater sends.
      headers: { "User-Agent": "electron-builder" },
      signal: controller.signal,
    });
    if (!response.ok) return false;
    return setAntigravityVersion(parseManifestVersion(await response.text()));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let timer = null;

/** Keep the release current for as long as the server runs. Idempotent. */
export function startAntigravityVersionRefresh() {
  if (timer) return;
  const tick = async () => {
    const ok = await refreshAntigravityVersion();
    timer = setTimeout(tick, ok ? VERSION_TTL_MS : VERSION_RETRY_MS);
    timer.unref?.();
  };
  timer = setTimeout(tick, 0);
  timer.unref?.();
}
