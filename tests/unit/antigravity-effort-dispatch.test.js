import { expect, it, vi } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ execute }) }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), updatePendingRequestTokens: vi.fn(),
  appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));

it("sends the mapped Antigravity wire model without a competing budget", async () => {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
  execute.mockResolvedValue({ response: new Response('mock stop', { status: 400 }), url: 'https://example.invalid', headers: {} });
  const body = { model: "ag/gemini-fixture", messages: [{ role: "user", content: "hello" }], reasoning_effort: "high", stream: false };
  const credentials = { antigravityEffort: "high", accessToken: "fixture-access", projectId: "fixture-project", antigravityVariant: "gemini-4-neon-high" };
  await handleChatCore({
    body, credentials, modelInfo: { provider: "antigravity", model: "gemini-fixture" },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, sourceFormatOverride: "openai", connectionId: "fixture",
    rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false, pxpipeEnabled: false,
  });
  expect(execute).toHaveBeenCalledOnce();
  const call = execute.mock.calls[0][0];
  const sent = new AntigravityExecutor().transformRequest(call.model, call.body, call.stream, credentials);
  expect(sent.model).toBe("gemini-4-neon-high");
  expect(sent.request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high", includeThoughts: true });
  expect(sent.request.generationConfig).not.toHaveProperty("maxOutputTokens");
  expect(body.reasoning_effort).toBe("high");
});

it("returns a typed request error while recording the actual Google 429", async () => {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
  const upstream = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." } };
  const transformedBody = { request: { systemInstruction: { parts: [{ text: "You are Hermes Agent" }] } } };
  execute.mockResolvedValueOnce({ response: Response.json(upstream, {status: 429}), transformedBody, headers: {} });
  const result = await handleChatCore({
    body: {model: "ag/gemini-test", messages: [{role: "user", content: "hello"}]},
    credentials: {projectId: "test-project"}, modelInfo: {provider: "antigravity", model: "gemini-test"},
    sourceFormatOverride: "openai", connectionId: "fixture", log: {debug: vi.fn(), info: vi.fn(), warn: vi.fn()},
    rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false, pxpipeEnabled: false,
  });
  expect(result).toMatchObject({success: false, status: 400, blockedReason: "antigravity_request_refusal", upstreamError: {status: 429, body: JSON.stringify(upstream)}});
  expect(result.response[Symbol.for(result.blockedReason)]).toBe(true);
});
