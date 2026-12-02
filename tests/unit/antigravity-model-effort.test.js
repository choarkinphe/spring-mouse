import { describe, expect, it } from "vitest";
import { antigravityThinkingConfig, groupAntigravityModels, getAntigravityEffort, selectAntigravityVariant } from "../../open-sse/services/antigravityModels.js";

const row = (id, name = id, kind) => ({ id, name, ...(kind ? { kind } : {}) });

describe("Antigravity model families", () => {
  it("groups sibling IDs, not unrelated models with the same label", () => {
    const [family, legacy, image, solo] = groupAntigravityModels([
      row("gemini-4-test-low", "Gemini 4 Test (Low)"),
      row("gemini-4-test-high", "Gemini 4 Test (High)"),
      row("gemini-legacy", "Gemini 4 Test"),
      row("gemini-image-high", "Image (High)", "image"),
      row("solo-high", "Solo (High)"),
    ]);
    expect(family).toEqual({
      id: "gemini-4-test", name: "Gemini 4 Test", thinkingLevels: ["low", "high"],
      antigravityVariants: { default: "gemini-4-test-high", levels: { low: "gemini-4-test-low", high: "gemini-4-test-high" } },
    });
    expect([legacy.id, image.id, solo.id]).toEqual(["gemini-legacy", "gemini-image-high", "solo-high"]);
  });

  it("uses distinct displayed levels when they disagree with ID suffixes", () => {
    const [family] = groupAntigravityModels([
      row("flash", "Flash"), row("flash-extra-low", "Flash (Low)"), row("flash-low", "Flash (Medium)"),
    ]);
    expect(family.antigravityVariants).toEqual({ default: "flash", levels: { low: "flash-extra-low", medium: "flash-low" } });
  });

  it("honors a suffix first, then the request effort, then the provider default", () => {
    expect(getAntigravityEffort("flash(high)", { reasoning_effort: "low" }, "medium")).toBe("high");
    expect(getAntigravityEffort("flash", { reasoning: { effort: "xhigh" } }, "low")).toBe("xhigh");
    expect(getAntigravityEffort("flash", { output_config: { effort: "medium" } }, "low")).toBe("medium");
    expect(getAntigravityEffort("flash", {}, "low")).toBe("low");
    expect(getAntigravityEffort("flash", { reasoning_effort: "auto" }, "low")).toBeNull();
  });

  it("never substitutes an unsupported explicit effort and observes combo ceilings", () => {
    const preset = { default: "flash-high", levels: { low: "flash-low", high: "flash-high" } };
    expect(selectAntigravityVariant(preset, "medium")).toBeNull();
    expect(selectAntigravityVariant(preset, "none")).toBeNull();
    expect(selectAntigravityVariant(preset, "high", "medium")).toBe("flash-low");
    expect(selectAntigravityVariant(preset, null, "medium")).toBe("flash-low");
    expect(selectAntigravityVariant(preset, null)).toBe("flash-high");
  });
});

it.each([
  ["gemini-4-neon-low", "low", "low"], ["gemini-4-hydrogen-xhigh", "xhigh", "xhigh"],
  ["gemini-3.1-pro-medium", "medium", "high"], ["gemini-4-neon-medium", "medium", "medium"],
])("uses the selected preset for %s", (id, at, expected) => {
  expect(antigravityThinkingConfig(id, at)).toEqual({ includeThoughts: true, thinkingLevel: expected });
  expect(antigravityThinkingConfig(id, null)).toBeNull();
});
