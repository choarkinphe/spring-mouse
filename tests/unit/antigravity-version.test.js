import { afterEach, describe, expect, it, vi } from "vitest";

const proxyAwareFetch = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));

const shared = await import("../../open-sse/providers/shared.js");
const { parseManifestVersion, refreshAntigravityVersion } = await import("../../open-sse/services/antigravityVersion.js");

const manifest = (version) => ({
  ok: true,
  status: 200,
  text: async () => `version: ${version}\nfiles:\n  - url: https://example.invalid/Antigravity.zip\npath: Antigravity.zip\n`,
});

describe("Antigravity client release", () => {
  afterEach(() => {
    proxyAwareFetch.mockReset();
    shared.setAntigravityVersion(shared.ANTIGRAVITY_DEFAULT_VERSION);
  });

  it("says the hub client at the default release until the manifest is read", () => {
    expect(shared.antigravityUserAgent()).toBe(`antigravity/hub/${shared.ANTIGRAVITY_DEFAULT_VERSION} darwin/arm64`);
  });

  it("takes the release the app's update manifest names", async () => {
    proxyAwareFetch.mockResolvedValue(manifest("2.41.3"));

    await expect(refreshAntigravityVersion()).resolves.toBe(true);

    expect(shared.getAntigravityVersion()).toBe("2.41.3");
    expect(shared.antigravityUserAgent()).toBe("antigravity/hub/2.41.3 darwin/arm64");
    const [url, options] = proxyAwareFetch.mock.calls[0];
    expect(url).toBe(shared.ANTIGRAVITY_VERSION_MANIFEST_URL);
    // Asked the way the app's own updater asks; no account token goes with it.
    expect(options.headers).toEqual({ "User-Agent": "electron-builder" });
  });

  it.each([
    ["an unreachable manifest", () => { throw new Error("network down"); }],
    ["an error answer", async () => ({ ok: false, status: 503, text: async () => "" })],
    ["a manifest with no version", async () => ({ ok: true, status: 200, text: async () => "files: []\n" })],
    ["a version that is not one", async () => manifest("latest; rm -rf")],
  ])("keeps the release it had on %s", async (_label, respond) => {
    shared.setAntigravityVersion("2.40.0");
    proxyAwareFetch.mockImplementation(respond);

    await expect(refreshAntigravityVersion()).resolves.toBe(false);

    expect(shared.getAntigravityVersion()).toBe("2.40.0");
  });

  it("reads the version line with or without quotes", () => {
    expect(parseManifestVersion("version: 2.36.0\nfiles:\n")).toBe("2.36.0");
    expect(parseManifestVersion("version: '2.36.0'\r\npath: x\n")).toBe("2.36.0");
    expect(parseManifestVersion("path: x\n")).toBe("");
  });
});
