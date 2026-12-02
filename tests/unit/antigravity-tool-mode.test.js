import { expect, it } from "vitest";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

const credentials = { projectId: "test-project" };
const body = () => ({ max_tokens: 32000, messages: [{ role: "user", content: "Hi" }], tools: [{ type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } }] });
function wire(model, config) {
  const envelope = openaiToAntigravityRequest(model, body(), true, credentials);
  if (config) envelope.request.toolConfig = config;
  return new AntigravityExecutor().transformRequest(model, envelope, true, credentials).request;
}
it("leaves tool mode at the Gemini default without dropping declarations", () => {
  const request = wire("gemini-4-neon-low");
  expect(request.tools[0].functionDeclarations[0].name).toBe("get_time");
  expect(request.toolConfig).toBeUndefined();
  expect(request.generationConfig?.maxOutputTokens).toBeUndefined();
});
it("keeps Claude's validated default and preserves explicit native Gemini choices", () => {
  expect(wire("claude-sonnet").toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
  const config = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_time"] } };
  expect(wire("gemini-4-neon-high", config).toolConfig).toEqual(config);
});
