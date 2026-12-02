import { describe, expect, it, vi } from "vitest";
import { checkAndRefreshToken } from "../../src/sse/services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { updateProviderConnection } from "../../src/lib/localDb.js";

vi.mock("open-sse/services/oauthCredentialManager.js", () => ({
  refreshProviderCredentials: vi.fn(async () => ({ accessToken: "refreshed" })),
  shouldRefreshCredentials: vi.fn(() => true),
}));
vi.mock("open-sse/services/projectId.js", () => ({
  invalidateProjectId: vi.fn(), removeConnection: vi.fn(),
  getProjectIdForConnection: vi.fn(async (_id, _token, provider = "gemini-cli") => `${provider}-project`),
}));
vi.mock("../../src/lib/localDb.js", () => ({ updateProviderConnection: vi.fn(async () => true) }));

describe("Google OAuth project after token refresh", () => {
  it.each(["antigravity", "gemini-cli"])("persists the project resolved for %s, not the other Google client", async (provider) => {
    const connectionId = `${provider}-connection`;
    await checkAndRefreshToken(provider, { connectionId, refreshToken: "fixture" }, { force: true });
    expect(getProjectIdForConnection).toHaveBeenCalledWith(connectionId, "refreshed", provider);
    await vi.waitFor(() => expect(updateProviderConnection).toHaveBeenCalledWith(connectionId, { projectId: `${provider}-project` }));
  });
});
