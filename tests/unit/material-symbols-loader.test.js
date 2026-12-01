import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const layout = readFileSync(new URL("../../src/app/layout.js", import.meta.url), "utf8");
const script = layout.match(/__html: `([^`]+)`/)[1];

function boot(fonts) {
  const classList = new Set();
  const addEventListener = vi.fn();
  runInNewContext(script, { document: { fonts, addEventListener, documentElement: { classList } } });
  expect(addEventListener).toHaveBeenCalledWith("DOMContentLoaded", expect.any(Function), { once: true });
  return { classList, domReady: addEventListener.mock.calls[0][1] };
}

it("waits for the actual icon face, not the general font-ready promise", async () => {
  let finishLoad;
  const load = vi.fn(() => new Promise((resolve) => { finishLoad = resolve; }));
  const { classList, domReady } = boot({ load, ready: Promise.resolve() });
  expect(load).not.toHaveBeenCalled();
  domReady();
  expect(load).toHaveBeenCalledWith('24px "Material Symbols Outlined"');
  await Promise.resolve();
  expect(classList.has("material-symbols-loaded")).toBe(false);
  finishLoad([{ status: "loaded" }]);
  await Promise.resolve();
  expect(classList.has("material-symbols-loaded")).toBe(true);
});

it.each([
  ["a missing font-face rule", () => Promise.resolve([])],
  ["a failed font download", () => Promise.reject(new Error("Font fetch failed"))],
  ["a font face that is not loaded", () => Promise.resolve([{ status: "error" }])],
  ["a browser without the font loading API", undefined],
])("keeps raw ligature text hidden with %s", async (_, load) => {
  const { classList, domReady } = boot(load && { load, ready: Promise.resolve() });
  domReady();
  await Promise.resolve();
  expect(classList.has("material-symbols-loaded")).toBe(false);
});
