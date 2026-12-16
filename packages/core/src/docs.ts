/**
 * Pure Markdown docs utilities (SPEC#Docs, T7.1):
 * wikilink parser, ATX heading parser, section lookup, task prompt builder, and docs index.
 * No I/O, no external dependencies, linear-time scanning on untrusted inputs.
 */

export type Wikilink = {
  doc: string;
  heading: string | null;
  start: number;
  end: number;
  line: number;
};

export type Heading = {
  level: number;
  text: string;
  start: number;
  line: number;
};

export type BuildTaskPromptTask = {
  code: string;
  title: string;
  description: string | null;
  checkCommand: string | null;
  linkedSpecSections: readonly string[];
};

export type BuildTaskPromptInput = {
  task: BuildTaskPromptTask;
  agentsMd: string | null;
  specMd: string | null;
  reviewNotes: string | null;
  template: string;
};

export type BuildTaskPromptResult = {
  prompt: string;
  missingSections: string[];
  truncated: string[];
};

export type DocInput = {
  name: string;
  path: string;
  text: string;
  updatedAt: string | null;
};

export type TaskInput = {
  code: string;
  title: string;
  linkedSpecSections: readonly string[];
  milestoneCode: string;
  createdAt: string | null;
};

export type DocNode = {
  id: string;
  kind: "doc";
  name: string;
  path: string;
  updatedAt: string | null;
};

export type HeadingNode = {
  id: string;
  kind: "heading";
  docId: string;
  level: 1 | 2 | 3;
  text: string;
  line: number;
};

export type TaskNode = {
  id: string;
  kind: "task";
  code: string;
  title: string;
  milestoneCode: string;
  createdAt: string | null;
};

export type DocsNode = DocNode | HeadingNode | TaskNode;

export type DocsEdge = {
  from: string;
  to: string;
  kind: "contains" | "links";
};

export type Backlink = {
  sourceId: string;
  sourceKind: "doc" | "task";
  source: string;
  line: number | null;
};

export type DocsWarning =
  | {
      kind: "broken-link";
      sourceId: string;
      sourceKind: "doc" | "task";
      source: string;
      target: string;
      line: number | null;
      message: string;
    }
  | {
      kind: "section-without-task";
      docId: string;
      headingId: string;
      heading: string;
      line: number;
      message: string;
    }
  | {
      kind: "task-without-spec";
      taskId: string;
      taskCode: string;
      message: string;
    }
  | {
      kind: "task-older-than-doc";
      taskId: string;
      taskCode: string;
      docId: string;
      docName: string;
      taskCreatedAt: string;
      docUpdatedAt: string;
      message: string;
    };

export type DocsIndex = {
  nodes: Map<string, DocsNode>;
  edges: DocsEdge[];
  backlinks: {
    docs: Map<string, Backlink[]>;
    headings: Map<string, Backlink[]>;
  };
  warnings: DocsWarning[];
};

export type TaskSubgraph = {
  task: TaskNode | null;
  sections: HeadingNode[];
  docs: DocNode[];
  otherSources: (DocNode | TaskNode)[];
  nodes: DocsNode[];
  edges: DocsEdge[];
};

const AGENTS_LIMIT = 20_000;
const SECTION_LIMIT = 12_000;
const ALL_SECTIONS_LIMIT = 40_000;

const CHAR_TAB = 9;
const CHAR_LF = 10;
const CHAR_CR = 13;
const CHAR_SPACE = 32;
const CHAR_HASH = 35;
const CHAR_LBRACKET = 91;
const CHAR_BACKSLASH = 92;
const CHAR_RBRACKET = 93;
const CHAR_BACKTICK = 96;
const CHAR_TILDE = 126;

type LineInfo = {
  start: number;
  end: number;
  nextStart: number;
  line: number;
  inFence: boolean;
  isBlank: boolean;
};

type BacktickRun = {
  start: number;
  end: number;
  len: number;
};

function isSpaceOrTab(code: number): boolean {
  return code === CHAR_SPACE || code === CHAR_TAB;
}

/**
 * Splits `text` into lines in a single O(N) pass, tracking CommonMark fenced code blocks
 * (``` and ~~~ with 0-3 leading spaces).
 */
function scanLines(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  const len = text.length;
  let pos = 0;
  let lineNum = 1;
  let openFence: { ch: number; count: number } | null = null;

  while (pos < len) {
    const start = pos;
    let end = pos;
    while (end < len) {
      const c = text.charCodeAt(end);
      if (c === CHAR_LF || c === CHAR_CR) break;
      end++;
    }

    let nextStart = end;
    if (end < len) {
      if (text.charCodeAt(end) === CHAR_CR && end + 1 < len && text.charCodeAt(end + 1) === CHAR_LF) {
        nextStart = end + 2;
      } else {
        nextStart = end + 1;
      }
    }

    let p = start;
    while (p < end && p - start < 3 && text.charCodeAt(p) === CHAR_SPACE) {
      p++;
    }

    let isBlank = true;
    for (let k = p; k < end; k++) {
      if (!isSpaceOrTab(text.charCodeAt(k))) {
        isBlank = false;
        break;
      }
    }

    const ch = p < end ? text.charCodeAt(p) : -1;
    let inFence = openFence !== null;

    if (openFence === null) {
      if (ch === CHAR_BACKTICK || ch === CHAR_TILDE) {
        let q = p;
        while (q < end && text.charCodeAt(q) === ch) q++;
        const count = q - p;
        if (count >= 3) {
          let valid = true;
          if (ch === CHAR_BACKTICK) {
            for (let k = q; k < end; k++) {
              if (text.charCodeAt(k) === CHAR_BACKTICK) {
                valid = false;
                break;
              }
            }
          }
          if (valid) {
            openFence = { ch, count };
            inFence = true;
          }
        }
      }
    } else if (ch === openFence.ch) {
      let q = p;
      while (q < end && text.charCodeAt(q) === ch) q++;
      const count = q - p;
      if (count >= openFence.count) {
        let onlyWs = true;
        for (let k = q; k < end; k++) {
          if (!isSpaceOrTab(text.charCodeAt(k))) {
            onlyWs = false;
            break;
          }
        }
        if (onlyWs) {
          openFence = null;
        }
      }
    }

    lines.push({ start, end, nextStart, line: lineNum, inFence, isBlank });
    pos = nextStart;
    lineNum++;
  }

  return lines;
}

function stripMdSuffix(name: string): string {
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

function normalizeHeadingText(heading: string): string {
  return heading.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseRawWikilinkInner(inner: string): { doc: string; heading: string | null } | null {
  const pipeIdx = inner.indexOf("|");
  const target = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
  const hashIdx = target.indexOf("#");
  const rawDoc = hashIdx === -1 ? target : target.slice(0, hashIdx);
  const rawHeading = hashIdx === -1 ? null : target.slice(hashIdx + 1);

  const doc = stripMdSuffix(rawDoc.trim()).trim();
  if (doc.length === 0) return null;

  const trimmedHeading = rawHeading === null ? "" : rawHeading.trim();
  const heading = trimmedHeading.length > 0 ? trimmedHeading : null;
  return { doc, heading };
}

/**
 * Parses `[[Doc]]` and `[[Doc#Heading]]` wikilinks outside fenced code blocks and inline code.
 * Runs in O(N) time even on adversarial inputs.
 */
export function parseWikilinks(text: string): Wikilink[] {
  const lines = scanLines(text);
  const results: Wikilink[] = [];
  let lineIdx = 0;

  while (lineIdx < lines.length) {
    const startLine = lines[lineIdx];
    if (startLine === undefined || startLine.inFence || startLine.isBlank) {
      lineIdx++;
      continue;
    }

    let endLineIdx = lineIdx;
    while (endLineIdx + 1 < lines.length) {
      const next = lines[endLineIdx + 1];
      if (next === undefined || next.inFence || next.isBlank) break;
      endLineIdx++;
    }

    // Pre-index all backtick runs in this paragraph so inline-code matching is O(P) total.
    const runs: BacktickRun[] = [];
    const runsByLen = new Map<number, number[]>();
    const cursorByLen = new Map<number, number>();

    for (let li = lineIdx; li <= endLineIdx; li++) {
      const ln = lines[li];
      if (ln === undefined) continue;
      let i = ln.start;
      while (i < ln.end) {
        if (text.charCodeAt(i) === CHAR_BACKTICK) {
          const runStart = i;
          while (i < ln.end && text.charCodeAt(i) === CHAR_BACKTICK) i++;
          const runLen = i - runStart;
          const runIndex = runs.length;
          runs.push({ start: runStart, end: i, len: runLen });
          let list = runsByLen.get(runLen);
          if (list === undefined) {
            list = [];
            runsByLen.set(runLen, list);
          }
          list.push(runIndex);
        } else {
          i++;
        }
      }
    }

    const matchInlineCodeFrom = (openEnd: number, openLen: number): number | null => {
      const list = runsByLen.get(openLen);
      if (list === undefined) return null;
      let cursor = cursorByLen.get(openLen) ?? 0;
      while (cursor < list.length) {
        const idx = list[cursor];
        if (idx === undefined) break;
        const candidate = runs[idx];
        if (candidate !== undefined && candidate.start >= openEnd) {
          cursorByLen.set(openLen, cursor + 1);
          return candidate.end;
        }
        cursor++;
      }
      cursorByLen.set(openLen, list.length);
      return null;
    };

    let curLi = lineIdx;
    let curLine = lines[curLi];
    if (curLine === undefined) {
      lineIdx = endLineIdx + 1;
      continue;
    }
    let pos = curLine.start;

    const syncLineToPos = (targetPos: number): void => {
      while (curLi < endLineIdx && curLine !== undefined && targetPos >= curLine.nextStart) {
        curLi++;
        curLine = lines[curLi];
      }
    };

    while (curLi <= endLineIdx && curLine !== undefined) {
      if (pos >= curLine.end) {
        if (curLi === endLineIdx) break;
        curLi++;
        curLine = lines[curLi];
        if (curLine === undefined) break;
        pos = curLine.start;
        continue;
      }

      const ch = text.charCodeAt(pos);

      // Handle backslash-escaped backtick outside inline code: \` escapes the single backtick.
      if (ch === CHAR_BACKSLASH && pos + 1 < curLine.end && text.charCodeAt(pos + 1) === CHAR_BACKTICK) {
        pos += 2;
        if (pos < curLine.end && text.charCodeAt(pos) === CHAR_BACKTICK) {
          const openStart = pos;
          let openEnd = pos;
          while (openEnd < curLine.end && text.charCodeAt(openEnd) === CHAR_BACKTICK) openEnd++;
          const closeEnd = matchInlineCodeFrom(openEnd, openEnd - openStart);
          if (closeEnd !== null) {
            pos = closeEnd;
            syncLineToPos(pos);
          } else {
            pos = openEnd;
          }
        }
        continue;
      }

      // Inline code span outside links.
      if (ch === CHAR_BACKTICK) {
        const openStart = pos;
        let openEnd = pos;
        while (openEnd < curLine.end && text.charCodeAt(openEnd) === CHAR_BACKTICK) openEnd++;
        const closeEnd = matchInlineCodeFrom(openEnd, openEnd - openStart);
        if (closeEnd !== null) {
          pos = closeEnd;
          syncLineToPos(pos);
        } else {
          pos = openEnd;
        }
        continue;
      }

      // Potential wikilink [[...]] on the current line.
      if (ch === CHAR_LBRACKET && pos + 1 < curLine.end && text.charCodeAt(pos + 1) === CHAR_LBRACKET) {
        let j = pos + 1;
        let matched = false;
        let abortedTo: number | null = null;

        while (j < curLine.end) {
          const jc = text.charCodeAt(j);

          if (jc === CHAR_BACKSLASH && j + 1 < curLine.end && text.charCodeAt(j + 1) === CHAR_BACKTICK) {
            j += 2;
            continue;
          }

          if (jc === CHAR_BACKTICK) {
            const btStart = j;
            let btEnd = j;
            while (btEnd < curLine.end && text.charCodeAt(btEnd) === CHAR_BACKTICK) btEnd++;
            const closeEnd = matchInlineCodeFrom(btEnd, btEnd - btStart);
            if (closeEnd !== null) {
              if (closeEnd > curLine.end) {
                abortedTo = closeEnd;
                break;
              }
              j = closeEnd;
            } else {
              j = btEnd;
            }
            continue;
          }

          if (jc === CHAR_LBRACKET && j + 1 < curLine.end && text.charCodeAt(j + 1) === CHAR_LBRACKET) {
            // Nested `[[`: abandon outer `[[` and restart at the inner `[[`.
            abortedTo = j;
            break;
          }

          if (
            j >= pos + 2 &&
            jc === CHAR_RBRACKET &&
            j + 1 < curLine.end &&
            text.charCodeAt(j + 1) === CHAR_RBRACKET
          ) {
            const parsed = parseRawWikilinkInner(text.slice(pos + 2, j));
            if (parsed !== null) {
              results.push({
                doc: parsed.doc,
                heading: parsed.heading,
                start: pos,
                end: j + 2,
                line: curLine.line,
              });
            }
            pos = j + 2;
            matched = true;
            break;
          }

          j++;
        }

        if (matched) continue;
        if (abortedTo !== null) {
          pos = abortedTo;
          syncLineToPos(pos);
          continue;
        }
        pos = curLine.end;
        continue;
      }

      pos++;
    }

    lineIdx = endLineIdx + 1;
  }

  return results;
}

/**
 * Parses ATX headings (levels 1-6) outside fenced code blocks, stripping trailing `#` runs.
 */
export function parseHeadings(text: string): Heading[] {
  const lines = scanLines(text);
  const headings: Heading[] = [];

  for (const ln of lines) {
    if (ln.inFence) continue;

    let p = ln.start;
    while (p < ln.end && p - ln.start < 3 && text.charCodeAt(p) === CHAR_SPACE) {
      p++;
    }

    let level = 0;
    while (p + level < ln.end && level < 7 && text.charCodeAt(p + level) === CHAR_HASH) {
      level++;
    }
    if (level < 1 || level > 6) continue;

    const afterHashes = p + level;
    if (afterHashes < ln.end && !isSpaceOrTab(text.charCodeAt(afterHashes))) {
      continue;
    }

    let cStart = afterHashes;
    let cEnd = ln.end;
    while (cStart < cEnd && isSpaceOrTab(text.charCodeAt(cStart))) cStart++;
    while (cEnd > cStart && isSpaceOrTab(text.charCodeAt(cEnd - 1))) cEnd--;

    let tEnd = cEnd;
    while (tEnd > cStart && text.charCodeAt(tEnd - 1) === CHAR_HASH) tEnd--;
    if (tEnd < cEnd) {
      if (tEnd === cStart || isSpaceOrTab(text.charCodeAt(tEnd - 1))) {
        cEnd = tEnd;
        while (cEnd > cStart && isSpaceOrTab(text.charCodeAt(cEnd - 1))) cEnd--;
      }
    }

    headings.push({
      level,
      text: text.slice(cStart, cEnd),
      start: ln.start,
      line: ln.line,
    });
  }

  return headings;
}

/**
 * Finds the first section matching `heading` (case-insensitive, trimmed, whitespace-collapsed),
 * returning its slice from the heading line up to the next heading of the same or higher level.
 */
export function findSection(text: string, heading: string): string | null {
  const target = normalizeHeadingText(heading);
  if (target.length === 0) return null;

  const headings = parseHeadings(text);
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    if (h === undefined) continue;
    if (normalizeHeadingText(h.text) !== target) continue;

    let end = text.length;
    for (let j = i + 1; j < headings.length; j++) {
      const next = headings[j];
      if (next !== undefined && next.level <= h.level) {
        end = next.start;
        break;
      }
    }
    return text.slice(h.start, end).trimEnd();
  }

  return null;
}

function longestBacktickRun(text: string): number {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === CHAR_BACKTICK) {
      curRun++;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }
  return maxRun;
}

function wrapInFence(text: string): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}\n${text}\n${fence}`;
}

function truncateWithNotice(
  text: string,
  limit: number,
  label: string,
): { text: string; truncated: boolean } {
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const notice = `\n\n[truncated ${label} — limit ${limit} chars]`;
  if (limit <= notice.length) {
    return { text: `[truncated ${label}]`, truncated: true };
  }
  return { text: text.slice(0, limit - notice.length) + notice, truncated: true };
}

function parseSectionRef(raw: string): { label: string; doc: string; heading: string | null } {
  let inner = raw.trim();
  if (inner.startsWith("[[") && inner.endsWith("]]")) {
    inner = inner.slice(2, -2).trim();
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx !== -1) inner = inner.slice(0, pipeIdx).trim();
  }
  const label = inner;
  const hashIdx = inner.indexOf("#");
  if (hashIdx === -1) {
    return { label, doc: "spec", heading: inner.length > 0 ? inner : null };
  }
  const prefix = stripMdSuffix(inner.slice(0, hashIdx).trim()).trim();
  const suffix = inner.slice(hashIdx + 1).trim();
  if (prefix.length === 0) {
    return { label, doc: "spec", heading: suffix.length > 0 ? suffix : null };
  }
  if (suffix.length === 0 && prefix.toLowerCase() !== "spec") {
    return { label, doc: "spec", heading: inner };
  }
  return { label, doc: prefix, heading: suffix.length > 0 ? suffix : null };
}

/**
 * Builds a task prompt from `template` in a single pass, embedding AGENTS.md and deduplicated
 * linked spec sections inside backtick fences longer than any backtick run inside them.
 */
export function buildTaskPrompt(input: BuildTaskPromptInput): BuildTaskPromptResult {
  const { task, agentsMd, specMd, reviewNotes, template } = input;
  const missingSections: string[] = [];
  const truncated: string[] = [];
  const truncatedSeen = new Set<string>();

  const recordTruncated = (name: string): void => {
    if (!truncatedSeen.has(name)) {
      truncatedSeen.add(name);
      truncated.push(name);
    }
  };

  let agentsRendered = "";
  if (agentsMd !== null) {
    const res = truncateWithNotice(agentsMd, AGENTS_LIMIT, "AGENTS.md");
    if (res.truncated) recordTruncated("AGENTS.md");
    agentsRendered = wrapInFence(res.text);
  }

  const seenSections = new Set<string>();
  const sectionBlocks: string[] = [];
  let remainingBudget = ALL_SECTIONS_LIMIT;

  for (const rawRef of task.linkedSpecSections) {
    const parsed = parseSectionRef(rawRef);
    if (parsed.label.length === 0) continue;

    const headingQuery = parsed.heading;
    const isSpecTarget = parsed.doc.toLowerCase() === "spec";
    const dedupKey = `${parsed.doc.toLowerCase()}#${headingQuery !== null ? normalizeHeadingText(headingQuery) : ""}`;
    if (seenSections.has(dedupKey)) continue;
    seenSections.add(dedupKey);

    const found =
      isSpecTarget && specMd !== null && headingQuery !== null ? findSection(specMd, headingQuery) : null;

    if (found === null) {
      missingSections.push(parsed.label);
      sectionBlocks.push(`Missing spec section: ${parsed.label}`);
      continue;
    }

    const cap = Math.min(SECTION_LIMIT, remainingBudget);
    const res = truncateWithNotice(found, cap, parsed.label);
    if (res.truncated) recordTruncated(parsed.label);
    remainingBudget = Math.max(0, remainingBudget - res.text.length);
    sectionBlocks.push(wrapInFence(res.text));
  }

  const replacements = new Map<string, string>([
    ["{{AGENTS}}", agentsRendered],
    ["{{CODE}}", task.code],
    ["{{TITLE}}", task.title],
    ["{{DESCRIPTION}}", task.description ?? ""],
    ["{{CHECK_COMMAND}}", task.checkCommand ?? ""],
    ["{{SPEC_SECTIONS}}", sectionBlocks.join("\n\n")],
    ["{{REVIEW_NOTES}}", reviewNotes ?? ""],
  ]);

  const prompt = template.replace(
    /\{\{(?:AGENTS|CODE|TITLE|DESCRIPTION|CHECK_COMMAND|SPEC_SECTIONS|REVIEW_NOTES)\}\}/g,
    (token) => replacements.get(token) ?? token,
  );

  return { prompt, missingSections, truncated };
}

function normalizeDocPath(path: string): string {
  const forward = path.trim().replaceAll("\\", "/");
  return forward.startsWith("./") ? forward.slice(2) : forward;
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?)?$/;

function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const ms = match[7] !== undefined ? Number(match[7].padEnd(3, "0").slice(0, 3)) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[9] !== undefined) {
    const offHour = Number(match[10]);
    const offMin = Number(match[11]);
    if (offHour > 23 || offMin > 59) return null;
    const sign = match[9] === "+" ? 1 : -1;
    offsetMs = sign * (offHour * 60 + offMin) * 60_000;
  }

  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  dt.setUTCHours(hour, minute, second, ms);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }

  const utcMs = dt.getTime() - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

type IndexedDoc = {
  input: DocInput;
  node: DocNode;
  key: string;
  allHeadingByNorm: Map<string, Heading>;
  headingNodeByNorm: Map<string, HeadingNode>;
  level2HeadingNodes: HeadingNode[];
};

/**
 * Builds an in-memory docs/tasks graph using Maps for all input-derived keys.
 */
export function buildDocsIndex(input: {
  docs: readonly DocInput[];
  tasks: readonly TaskInput[];
}): DocsIndex {
  const nodes = new Map<string, DocsNode>();
  const edges: DocsEdge[] = [];
  const docBacklinks = new Map<string, Backlink[]>();
  const headingBacklinks = new Map<string, Backlink[]>();
  const warnings: DocsWarning[] = [];

  const docByPath = new Map<string, IndexedDoc>();
  const docByName = new Map<string, IndexedDoc>();
  const indexedDocs: IndexedDoc[] = [];

  for (const doc of input.docs) {
    const normPath = stripMdSuffix(normalizeDocPath(doc.path)).trim();
    const normName = stripMdSuffix(doc.name.trim()).trim();
    const baseKey = (normPath.length > 0 ? normPath : normName).toLowerCase();

    let docId = `doc:${baseKey}`;
    let suffix = 2;
    while (nodes.has(docId)) {
      docId = `doc:${baseKey}#${suffix}`;
      suffix++;
    }

    const docNode: DocNode = {
      id: docId,
      kind: "doc",
      name: doc.name,
      path: doc.path,
      updatedAt: doc.updatedAt,
    };
    nodes.set(docId, docNode);
    docBacklinks.set(docId, []);

    const headings = parseHeadings(doc.text);
    const allHeadingByNorm = new Map<string, Heading>();
    const headingNodeByNorm = new Map<string, HeadingNode>();
    const level2HeadingNodes: HeadingNode[] = [];
    const occByNorm = new Map<string, number>();

    for (const h of headings) {
      const norm = normalizeHeadingText(h.text);
      if (!allHeadingByNorm.has(norm)) {
        allHeadingByNorm.set(norm, h);
      }

      if (h.level >= 1 && h.level <= 3) {
        const occ = (occByNorm.get(norm) ?? 0) + 1;
        occByNorm.set(norm, occ);

        let headingId = occ === 1 ? `heading:${baseKey}#${norm}` : `heading:${baseKey}#${norm}#${occ}`;
        let hSuffix = 2;
        while (nodes.has(headingId)) {
          headingId = `heading:${baseKey}#${norm}@${h.line}#${hSuffix}`;
          hSuffix++;
        }

        const headingNode: HeadingNode = {
          id: headingId,
          kind: "heading",
          docId,
          level: h.level as 1 | 2 | 3,
          text: h.text,
          line: h.line,
        };
        nodes.set(headingId, headingNode);
        headingBacklinks.set(headingId, []);
        edges.push({ from: docId, to: headingId, kind: "contains" });

        if (!headingNodeByNorm.has(norm)) {
          headingNodeByNorm.set(norm, headingNode);
        }
        if (h.level === 2) {
          level2HeadingNodes.push(headingNode);
        }
      }
    }

    const entry: IndexedDoc = {
      input: doc,
      node: docNode,
      key: baseKey,
      allHeadingByNorm,
      headingNodeByNorm,
      level2HeadingNodes,
    };
    indexedDocs.push(entry);

    if (normPath.length > 0 && !docByPath.has(normPath.toLowerCase())) {
      docByPath.set(normPath.toLowerCase(), entry);
    }
    if (normName.length > 0 && !docByName.has(normName.toLowerCase())) {
      docByName.set(normName.toLowerCase(), entry);
    }
    const baseFile = stripMdSuffix(basenameOf(normPath)).trim().toLowerCase();
    if (baseFile.length > 0 && !docByName.has(baseFile)) {
      docByName.set(baseFile, entry);
    }
  }

  const resolveDoc = (rawNameOrPath: string): IndexedDoc | undefined => {
    const key = stripMdSuffix(normalizeDocPath(rawNameOrPath)).trim().toLowerCase();
    if (key.length === 0) return undefined;
    return docByPath.get(key) ?? docByName.get(key);
  };

  // Index wikilinks inside every document.
  for (const entry of indexedDocs) {
    const links = parseWikilinks(entry.input.text);
    for (const link of links) {
      const targetDoc = resolveDoc(link.doc);
      if (targetDoc === undefined) {
        const targetStr = link.heading !== null ? `${link.doc}#${link.heading}` : link.doc;
        warnings.push({
          kind: "broken-link",
          sourceId: entry.node.id,
          sourceKind: "doc",
          source: entry.node.name,
          target: targetStr,
          line: link.line,
          message: `Broken link in ${entry.node.name}:${link.line}: document "${link.doc}" not found`,
        });
        continue;
      }

      if (link.heading !== null) {
        const normH = normalizeHeadingText(link.heading);
        if (normH.length === 0 || !targetDoc.allHeadingByNorm.has(normH)) {
          warnings.push({
            kind: "broken-link",
            sourceId: entry.node.id,
            sourceKind: "doc",
            source: entry.node.name,
            target: `${link.doc}#${link.heading}`,
            line: link.line,
            message: `Broken link in ${entry.node.name}:${link.line}: heading "${link.heading}" not found in ${targetDoc.node.name}`,
          });
          continue;
        }

        const headingNode = targetDoc.headingNodeByNorm.get(normH);
        const targetId = headingNode !== undefined ? headingNode.id : targetDoc.node.id;
        edges.push({ from: entry.node.id, to: targetId, kind: "links" });

        const backlink: Backlink = {
          sourceId: entry.node.id,
          sourceKind: "doc",
          source: entry.node.name,
          line: link.line,
        };
        docBacklinks.get(targetDoc.node.id)?.push(backlink);
        if (headingNode !== undefined) {
          headingBacklinks.get(headingNode.id)?.push(backlink);
        }
      } else {
        edges.push({ from: entry.node.id, to: targetDoc.node.id, kind: "links" });
        docBacklinks.get(targetDoc.node.id)?.push({
          sourceId: entry.node.id,
          sourceKind: "doc",
          source: entry.node.name,
          line: link.line,
        });
      }
    }
  }

  // Index tasks and their spec links.
  const linkedByTasks = new Set<string>();

  for (const task of input.tasks) {
    let taskId = `task:${task.code}`;
    let tSuffix = 2;
    while (nodes.has(taskId)) {
      taskId = `task:${task.code}#${tSuffix}`;
      tSuffix++;
    }

    const taskNode: TaskNode = {
      id: taskId,
      kind: "task",
      code: task.code,
      title: task.title,
      milestoneCode: task.milestoneCode,
      createdAt: task.createdAt,
    };
    nodes.set(taskId, taskNode);

    const nonEmptyRefs = task.linkedSpecSections.filter((s) => s.trim().length > 0);
    if (nonEmptyRefs.length === 0) {
      warnings.push({
        kind: "task-without-spec",
        taskId,
        taskCode: task.code,
        message: `Task ${task.code} has no linked spec sections`,
      });
      continue;
    }

    const seenTargets = new Set<string>();
    const linkedDocs = new Map<string, IndexedDoc>();

    for (const rawRef of nonEmptyRefs) {
      const parsed = parseSectionRef(rawRef);
      const targetDoc = resolveDoc(parsed.doc);
      if (targetDoc === undefined) {
        warnings.push({
          kind: "broken-link",
          sourceId: taskId,
          sourceKind: "task",
          source: task.code,
          target: parsed.label,
          line: null,
          message: `Broken link in task ${task.code}: document "${parsed.doc}" not found`,
        });
        continue;
      }

      linkedDocs.set(targetDoc.node.id, targetDoc);

      if (parsed.heading !== null) {
        const normH = normalizeHeadingText(parsed.heading);
        if (normH.length === 0 || !targetDoc.allHeadingByNorm.has(normH)) {
          warnings.push({
            kind: "broken-link",
            sourceId: taskId,
            sourceKind: "task",
            source: task.code,
            target: parsed.label,
            line: null,
            message: `Broken link in task ${task.code}: heading "${parsed.heading}" not found in ${targetDoc.node.name}`,
          });
          continue;
        }

        const headingNode = targetDoc.headingNodeByNorm.get(normH);
        const targetId = headingNode !== undefined ? headingNode.id : targetDoc.node.id;
        if (headingNode !== undefined) {
          linkedByTasks.add(headingNode.id);
        }

        if (!seenTargets.has(targetId)) {
          seenTargets.add(targetId);
          edges.push({ from: taskId, to: targetId, kind: "links" });
          const backlink: Backlink = {
            sourceId: taskId,
            sourceKind: "task",
            source: task.code,
            line: null,
          };
          docBacklinks.get(targetDoc.node.id)?.push(backlink);
          if (headingNode !== undefined) {
            headingBacklinks.get(headingNode.id)?.push(backlink);
          }
        }
      } else if (!seenTargets.has(targetDoc.node.id)) {
        seenTargets.add(targetDoc.node.id);
        edges.push({ from: taskId, to: targetDoc.node.id, kind: "links" });
        docBacklinks.get(targetDoc.node.id)?.push({
          sourceId: taskId,
          sourceKind: "task",
          source: task.code,
          line: null,
        });
      }
    }

    const taskCreatedMs = parseTimestamp(task.createdAt);
    if (taskCreatedMs !== null && task.createdAt !== null) {
      for (const docEntry of linkedDocs.values()) {
        const docUpdatedMs = parseTimestamp(docEntry.node.updatedAt);
        if (docUpdatedMs !== null && docEntry.node.updatedAt !== null && docUpdatedMs > taskCreatedMs) {
          warnings.push({
            kind: "task-older-than-doc",
            taskId,
            taskCode: task.code,
            docId: docEntry.node.id,
            docName: docEntry.node.name,
            taskCreatedAt: task.createdAt,
            docUpdatedAt: docEntry.node.updatedAt,
            message: `Task ${task.code} (${task.createdAt}) is older than linked doc ${docEntry.node.name} (${docEntry.node.updatedAt})`,
          });
        }
      }
    }
  }

  // Warn on level-2 SPEC headings with no task.
  const specDoc = resolveDoc("spec");
  if (specDoc !== undefined) {
    for (const h of specDoc.level2HeadingNodes) {
      if (!linkedByTasks.has(h.id)) {
        warnings.push({
          kind: "section-without-task",
          docId: specDoc.node.id,
          headingId: h.id,
          heading: h.text,
          line: h.line,
          message: `SPEC section "${h.text}" (line ${h.line}) has no linked task`,
        });
      }
    }
  }

  return {
    nodes,
    edges,
    backlinks: {
      docs: docBacklinks,
      headings: headingBacklinks,
    },
    warnings,
  };
}

/**
 * Extracts the subgraph for a single task: the task, the sections it links, their docs,
 * and any other tasks or docs that also link to those sections.
 */
export function taskSubgraph(index: DocsIndex, taskCode: string): TaskSubgraph {
  let taskNode: TaskNode | null = null;
  const directCandidate = index.nodes.get(`task:${taskCode}`);
  if (directCandidate !== undefined && directCandidate.kind === "task") {
    taskNode = directCandidate;
  } else {
    for (const node of index.nodes.values()) {
      if (node.kind === "task" && node.code === taskCode) {
        taskNode = node;
        break;
      }
    }
  }

  if (taskNode === null) {
    return {
      task: null,
      sections: [],
      docs: [],
      otherSources: [],
      nodes: [],
      edges: [],
    };
  }

  const sectionsMap = new Map<string, HeadingNode>();
  const docsMap = new Map<string, DocNode>();
  const otherSourcesMap = new Map<string, DocNode | TaskNode>();
  const subEdges: DocsEdge[] = [];

  for (const edge of index.edges) {
    if (edge.from !== taskNode.id || edge.kind !== "links") continue;
    const target = index.nodes.get(edge.to);
    if (target === undefined) continue;

    if (target.kind === "heading") {
      sectionsMap.set(target.id, target);
      const parentDoc = index.nodes.get(target.docId);
      if (parentDoc !== undefined && parentDoc.kind === "doc") {
        docsMap.set(parentDoc.id, parentDoc);
      }
    } else if (target.kind === "doc") {
      docsMap.set(target.id, target);
    }
    subEdges.push(edge);
  }

  for (const edge of index.edges) {
    if (edge.kind === "contains" && docsMap.has(edge.from) && sectionsMap.has(edge.to)) {
      subEdges.push(edge);
      continue;
    }

    if (edge.kind === "links" && edge.from !== taskNode.id && sectionsMap.has(edge.to)) {
      const src = index.nodes.get(edge.from);
      if (src !== undefined && (src.kind === "doc" || src.kind === "task")) {
        otherSourcesMap.set(src.id, src);
        subEdges.push(edge);
      }
    }
  }

  const sections = [...sectionsMap.values()];
  const docs = [...docsMap.values()];
  const otherSources = [...otherSourcesMap.values()];

  const nodeUnion = new Map<string, DocsNode>();
  nodeUnion.set(taskNode.id, taskNode);
  for (const s of sections) nodeUnion.set(s.id, s);
  for (const d of docs) nodeUnion.set(d.id, d);
  for (const o of otherSources) nodeUnion.set(o.id, o);

  return {
    task: taskNode,
    sections,
    docs,
    otherSources,
    nodes: [...nodeUnion.values()],
    edges: subEdges,
  };
}
