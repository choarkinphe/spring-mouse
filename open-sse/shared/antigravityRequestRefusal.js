// Known request-refusal signatures from magpie-community/plugins df2e37e,
// packages/antigravity/index.mjs (MIT). Diagnostic only: never modify the prompt.
const signatures = [
  "x-anthropic-billing-header:",
  "built on anthropic's claude agent sdk",
  "you are codex, an agent based on gpt-5",
  "you are codex, a coding agent based on gpt-5",
  "rfc 2119 keywords: must, required, should, recommended, may, optional.",
  "you are hermes agent",
  "an intelligent ai assistant created by nous research",
  "you are opencode",
  "you are a coding agent running in the codex cli",
  "a coding assistant running inside pi",
  "you are an ai agent powered by deepseek harness",
  "you are claude code, anthropic's official cli for claude",
  "the browser provides no implicit dom, route, or screenshot context."
];
export const ANTIGRAVITY_REQUEST_REFUSAL = "antigravity_request_refusal";

export function isAntigravityRequestRefusal(response, rawError, sent) {
  if (response?.status !== 429 || response.headers?.get?.("retry-after") != null) return false;
  let e;
  try { e = typeof rawError === "string" ? JSON.parse(rawError)?.error : rawError?.error; } catch { return false; }
  // Match only Google's bare envelope. Structured quota violations, reset hints,
  // other messages and unknown evidence retain the existing cooldown behavior.
  if (e?.code !== 429 || e.status !== "RESOURCE_EXHAUSTED" ||
      !/^resource has been exhausted(?: \(e\.g\. check quota\))?\.?$/i.test(e.message) ||
      Object.keys(e).some(k => !["code", "status", "message"].includes(k))) return false;
  const parts = sent?.request?.systemInstruction?.parts;
  if (!Array.isArray(parts)) return false;
  const system = parts.map(p => typeof p?.text === "string" ? p.text : "").join(" ")
    .toLowerCase().replace(/[\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]/g, "").replace(/\s+/g, " ");
  return signatures.some(s => system.includes(s));
}
