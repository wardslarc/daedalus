/**
 * Pure helpers for the global Quick Switcher (Ctrl+K) and Command Palette (Ctrl+P) (T7.3).
 */

export type PaletteMode = "switcher" | "commands";

export type ShortcutEventLike = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

const TERMINAL_SELECTOR =
  '.xterm, .xterm-helper-textarea, .console-terminal, .console-output, [data-terminal-surface="true"]';

function isElementInTerminal(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const candidate = el as { closest?: (selector: string) => Element | null };
  if (typeof candidate.closest !== "function") return false;
  return candidate.closest(TERMINAL_SELECTOR) !== null;
}

/**
 * Returns true if the user is currently typing inside an xterm.js terminal or workshop console.
 * When true, Ctrl+K and Ctrl+P must pass through to the terminal instead of opening a palette.
 */
export function isTypingInTerminal(
  target: EventTarget | null,
  activeElement?: Element | null,
): boolean {
  return isElementInTerminal(target) || isElementInTerminal(activeElement);
}

/**
 * Matches Ctrl+K / Cmd+K -> "switcher" and Ctrl+P / Cmd+P -> "commands".
 */
export function matchShortcut(event: ShortcutEventLike): PaletteMode | null {
  if (!(event.ctrlKey || event.metaKey)) return null;
  if (event.altKey || event.shiftKey) return null;
  const lower = event.key.toLowerCase();
  if (lower === "k") return "switcher";
  if (lower === "p") return "commands";
  return null;
}

/**
 * Case-insensitive multi-token substring filter, ranking prefix matches before mid-string matches.
 */
export function filterPaletteItems<T>(
  items: readonly T[],
  query: string,
  getSearchText: (item: T) => string,
): T[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return [...items];

  const prefixMatches: T[] = [];
  const otherMatches: T[] = [];

  for (const item of items) {
    const text = getSearchText(item).toLowerCase();
    if (!tokens.every((t) => text.includes(t))) continue;
    if (text.startsWith(tokens[0]!)) {
      prefixMatches.push(item);
    } else {
      otherMatches.push(item);
    }
  }

  return [...prefixMatches, ...otherMatches];
}
