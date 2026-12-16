import { describe, expect, it } from "vitest";
import {
  filterPaletteItems,
  isTypingInTerminal,
  matchShortcut,
} from "./palette-shortcuts";

describe("palette-shortcuts (T7.3)", () => {
  it("matchShortcut matches Ctrl+K / Cmd+K and Ctrl+P / Cmd+P only without Alt/Shift", () => {
    expect(
      matchShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    ).toBe("switcher");
    expect(
      matchShortcut({ key: "K", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }),
    ).toBe("switcher");
    expect(
      matchShortcut({ key: "p", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    ).toBe("commands");
    expect(
      matchShortcut({ key: "P", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }),
    ).toBe("commands");

    expect(
      matchShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }),
    ).toBeNull();
    expect(
      matchShortcut({ key: "p", ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }),
    ).toBeNull();
    expect(
      matchShortcut({ key: "k", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }),
    ).toBeNull();
  });

  it("isTypingInTerminal detects xterm/terminal elements via closest()", () => {
    const insideTerminal = {
      closest: (sel: string) => (sel.includes(".xterm") ? ({} as Element) : null),
    } as unknown as EventTarget;
    const normalInput = {
      closest: () => null,
    } as unknown as EventTarget;

    expect(isTypingInTerminal(insideTerminal, null)).toBe(true);
    expect(isTypingInTerminal(normalInput, insideTerminal as Element)).toBe(true);
    expect(isTypingInTerminal(normalInput, normalInput as Element)).toBe(false);
    expect(isTypingInTerminal(null, null)).toBe(false);
  });

  it("filterPaletteItems matches multi-token queries case-insensitively and ranks prefix matches first", () => {
    const items = [
      { id: "1", text: "docs/SPEC.md" },
      { id: "2", text: "SPEC — Auth Flow" },
      { id: "3", text: "T1.1 Build spec parser" },
      { id: "4", text: "README.md" },
    ];

    const specMatches = filterPaletteItems(items, "spec", (i) => i.text);
    expect(specMatches.map((i) => i.id)).toEqual(["2", "1", "3"]);

    const multiToken = filterPaletteItems(items, "t1.1 parser", (i) => i.text);
    expect(multiToken.map((i) => i.id)).toEqual(["3"]);

    expect(filterPaletteItems(items, "   ", (i) => i.text)).toHaveLength(4);
  });
});
