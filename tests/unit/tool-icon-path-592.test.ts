/**
 * #592: the one rule that maps a stored tool-logo path to the served one, and the detail page's use of it.
 */
import { describe, expect, it } from "vitest";
import { detailIconPath, toolIconPath } from "../../lib/tools/tool-icon-path";

describe("toolIconPath", () => {
  it.each([
    ["/tools/x.png", "/tool-icons/x.png"],
    ["/tool-icons/x.png", "/tool-icons/x.png"],
    ["https://made-up.invalid/tools/x.png", "https://made-up.invalid/tools/x.png"],
    ["", null],
    [null, null],
    [undefined, null],
  ])("maps %s to %s", (stored, expected) => {
    expect(toolIconPath(stored)).toBe(expected);
  });
});

describe("detailIconPath", () => {
  it.each([
    ["cursor", "/tool-icons/cursor.png"],
    ["claude-code", "/tool-icons/claude-code.png"],
    ["qwen-code", "/tools/qwen-code.png"],
  ])("maps the stored path of %s to %s", (slug, expected) => {
    expect(detailIconPath(slug, `/tools/${slug}.png`)).toBe(expected);
  });
});
