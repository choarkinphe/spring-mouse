// Each Magpie installation is a separate compatible node (and model directory).
export const MAGPIE_PROVIDER_PREFIX = "openai-compatible-magpie-";
export const MAGPIE_ICON = "/providers/magpie.svg";
export const isMagpieProvider = (id) => typeof id === "string" && id.startsWith(MAGPIE_PROVIDER_PREFIX);

export function normalizeMagpieBaseUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "";
    const path = url.pathname.replace(/\/+$/, "");
    if (/\/v1\//.test(path)) return ""; // Not an individual API endpoint.
    url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
    return url.href;
  } catch {
    return "";
  }
}
