import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildDocsIndex,
  buildTaskPrompt,
  findSection,
  parseHeadings,
  parseWikilinks,
  taskSubgraph,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

describe("parseWikilinks", () => {
  it("parses [[Doc]] and [[Doc#Heading]], trims parts, and strips .md suffix", () => {
    const text = "See [[SPEC.md#Docs]] and [[  PLAN.md  |  Plan Label  ]] and [[SPEC#]]";
    const links = parseWikilinks(text);

    expect(links).toHaveLength(3);
    expect(links[0]).toMatchObject({ doc: "SPEC", heading: "Docs", line: 1 });
    expect(text.slice(links[0]!.start, links[0]!.end)).toBe("[[SPEC.md#Docs]]");

    expect(links[1]).toMatchObject({ doc: "PLAN", heading: null, line: 1 });
    expect(text.slice(links[1]!.start, links[1]!.end)).toBe("[[  PLAN.md  |  Plan Label  ]]");

    expect(links[2]).toMatchObject({ doc: "SPEC", heading: null, line: 1 });
    expect(text.slice(links[2]!.start, links[2]!.end)).toBe("[[SPEC#]]");
  });

  it("drops labels even when label contains # and preserves heading when # precedes |", () => {
    const text = "[[Doc#Sec|label#with#hash]] and [[Doc#|ignored]]";
    expect(parseWikilinks(text).map((l) => ({ doc: l.doc, heading: l.heading }))).toEqual([
      { doc: "Doc", heading: "Sec" },
      { doc: "Doc", heading: null },
    ]);
  });

  it("tracks 1-based lines and exact offsets across CRLF line endings", () => {
    const text = "Line 1\r\nSee [[SPEC#Docs]] here\r\nAnd [[PLAN]]";
    const links = parseWikilinks(text);

    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ doc: "SPEC", heading: "Docs", line: 2 });
    expect(text.slice(links[0]!.start, links[0]!.end)).toBe("[[SPEC#Docs]]");

    expect(links[1]).toMatchObject({ doc: "PLAN", heading: null, line: 3 });
    expect(text.slice(links[1]!.start, links[1]!.end)).toBe("[[PLAN]]");
  });

  it("ignores links inside ``` and ~~~ fenced code blocks (including nested/unclosed)", () => {
    const text = [
      "Before [[A]]",
      "```md",
      "[[InBackticks]]",
      "```",
      "~~~",
      "[[InTildes]]",
      "~~~",
      "````md",
      "```",
      "[[StillFenced]]",
      "````",
      "Middle [[B]]",
      "```",
      "[[UnclosedFence]]",
    ].join("\n");

    expect(parseWikilinks(text).map((l) => l.doc)).toEqual(["A", "B"]);
  });

  it("ignores links inside inline code (single, multi-backtick, and multiline in paragraph)", () => {
    const text = [
      "Inline `[[Code1]]` and `` [[Code2]] `` and ``` [[Code3]] ```.",
      "Multiline `start",
      "[[Code4]]",
      "end` then [[Real1]].",
      "Escaped \\`[[Real2]]`.",
      "",
      "Four-backtick ```` `[[Code5]]` ````.",
    ].join("\n");

    expect(parseWikilinks(text).map((l) => l.doc)).toEqual(["Real1", "Real2"]);
  });

  it("treats ```foo``` on one line as inline code, not an opening fence", () => {
    const text = "```[[NotAFence]]``` then [[After]]";
    expect(parseWikilinks(text).map((l) => l.doc)).toEqual(["After"]);
  });

  it("ignores empty docs, unclosed [[, multiline links, and nested [[", () => {
    const text = [
      "[[]] [[   ]] [[#Heading]] [[|label]] [[.md]]",
      "[[Unclosed",
      "[[Spanning",
      "Lines]]",
      "[[outer [[Inner]]",
      "[[[Triple]]]",
      "[[unclosed `code]]`",
    ].join("\n");

    expect(parseWikilinks(text).map((l) => l.doc)).toEqual(["Inner", "Triple"]);
  });

  it("handles 1 MB of [[ and 1 MB of backticks in under 1 second each", () => {
    const oneMbBrackets = "[[".repeat(524_288);
    const t0 = performance.now();
    const resBrackets = parseWikilinks(oneMbBrackets);
    const elapsedBrackets = performance.now() - t0;
    expect(resBrackets).toEqual([]);
    expect(elapsedBrackets).toBeLessThan(1000);

    const oneMbBackticks = "`".repeat(1_048_576);
    const t1 = performance.now();
    const resBackticks = parseWikilinks(oneMbBackticks);
    const elapsedBackticks = performance.now() - t1;
    expect(resBackticks).toEqual([]);
    expect(elapsedBackticks).toBeLessThan(1000);

    const oneMbAlternating = "` a ".repeat(262_144) + "[[SPEC#Docs]]";
    const t2 = performance.now();
    const resAlt = parseWikilinks(oneMbAlternating);
    const elapsedAlt = performance.now() - t2;
    expect(resAlt.map((l) => `${l.doc}#${l.heading}`)).toEqual(["SPEC#Docs"]);
    expect(elapsedAlt).toBeLessThan(1000);
  });
});

describe("parseHeadings", () => {
  it("parses ATX headings 1-6 outside fences and removes trailing # runs", () => {
    const text = [
      "# Title ###  ",
      "##   Sub ##",
      "### C#",
      "###### Deep",
      "####### Too deep",
      "#NoSpace",
      "    # Indented code",
      "```",
      "# Inside fence",
      "```",
      "~~~",
      "## Inside tilde fence",
      "~~~",
      "## ###",
    ].join("\n");

    expect(parseHeadings(text)).toEqual([
      { level: 1, text: "Title", start: 0, line: 1 },
      { level: 2, text: "Sub", start: 14, line: 2 },
      { level: 3, text: "C#", start: 26, line: 3 },
      { level: 6, text: "Deep", start: 33, line: 4 },
      { level: 2, text: "", start: 144, line: 14 },
    ]);
  });

  it("handles CRLF, unicode headings, duplicate headings, and heading named constructor", () => {
    const text = "## Café 🚀\r\n## 日本語\r\n## constructor\r\n## constructor\r\n";
    expect(parseHeadings(text)).toEqual([
      { level: 2, text: "Café 🚀", start: 0, line: 1 },
      { level: 2, text: "日本語", start: 12, line: 2 },
      { level: 2, text: "constructor", start: 20, line: 3 },
      { level: 2, text: "constructor", start: 36, line: 4 },
    ]);
  });
});

describe("findSection", () => {
  it("matches case-insensitively after trim & whitespace collapse, first match, up to same/higher level", () => {
    const md = [
      "# Spec",
      "",
      "## Usage   and\tquota",
      "Main details",
      "",
      "### Subsection",
      "Sub details",
      "",
      "## Usage and quota",
      "Duplicate second match",
      "",
      "# Next Top",
      "End",
    ].join("\n");

    expect(findSection(md, "  usage\t and   QUOTA  ")).toBe(
      [
        "## Usage   and\tquota",
        "Main details",
        "",
        "### Subsection",
        "Sub details",
      ].join("\n"),
    );

    expect(findSection(md, "Next Top")).toBe("# Next Top\nEnd");
    expect(findSection(md, "Missing")).toBeNull();
    expect(findSection(md, "   ")).toBeNull();
  });

  it("handles CRLF, unicode headings, and a heading named constructor", () => {
    const md = "## Café\r\nCoffee\r\n\r\n## constructor\r\nSafe\r\n";
    expect(findSection(md, "café")).toBe("## Café\r\nCoffee");
    expect(findSection(md, "constructor")).toBe("## constructor\r\nSafe");
  });
});

describe("buildTaskPrompt", () => {
  const baseTemplate = [
    "AGENTS:",
    "{{AGENTS}}",
    "CODE: {{CODE}}",
    "TITLE: {{TITLE}}",
    "DESC: {{DESCRIPTION}}",
    "CHECK: {{CHECK_COMMAND}}",
    "SPEC:",
    "{{SPEC_SECTIONS}}",
    "NOTES: {{REVIEW_NOTES}}",
  ].join("\n");

  it("includes AGENTS.md, task fields, and only deduplicated linked spec sections", () => {
    const specMd = [
      "## Alpha",
      "Alpha body",
      "",
      "## Beta",
      "Beta body",
      "",
      "## Gamma",
      "Gamma body",
    ].join("\n");

    const res = buildTaskPrompt({
      task: {
        code: "T7.1",
        title: "Docs core",
        description: "Implement parser",
        checkCommand: "pnpm test",
        linkedSpecSections: ["SPEC#Beta", "beta", "  BETA  ", "MissingOne"],
      },
      agentsMd: "Follow rules",
      specMd,
      reviewNotes: "Looks good",
      template: baseTemplate,
    });

    expect(res.missingSections).toEqual(["MissingOne"]);
    expect(res.truncated).toEqual([]);
    expect(res.prompt).toContain("Follow rules");
    expect(res.prompt).toContain("Beta body");
    expect(res.prompt).not.toContain("Alpha body");
    expect(res.prompt).not.toContain("Gamma body");
    expect(res.prompt).toContain("Missing spec section: MissingOne");
    expect(res.prompt.indexOf("Beta body")).toBe(res.prompt.lastIndexOf("Beta body"));
  });

  it("wraps embedded docs in a fence longer than any backtick run inside them", () => {
    const agentsMd = "Use ```ts\ncode\n``` and ````md\ninner\n```` here.";
    const specMd = "## Docs\nExample with `````five````` backticks.";

    const res = buildTaskPrompt({
      task: {
        code: "T1",
        title: "Fence",
        description: null,
        checkCommand: null,
        linkedSpecSections: ["Docs"],
      },
      agentsMd,
      specMd,
      reviewNotes: null,
      template: "{{AGENTS}}\n---\n{{SPEC_SECTIONS}}",
    });

    expect(res.prompt).toContain("`````\n" + agentsMd + "\n`````");
    expect(res.prompt).toContain("``````\n" + specMd + "\n``````");
  });

  it("replaces all placeholders in ONE pass without template or $& injection across every value", () => {
    const makePayload = (tag: string) =>
      `[${tag}: {{AGENTS}} {{CODE}} {{TITLE}} {{DESCRIPTION}} {{CHECK_COMMAND}} {{SPEC_SECTIONS}} {{REVIEW_NOTES}} $& $$ $1]`;

    const res = buildTaskPrompt({
      task: {
        code: makePayload("CODE"),
        title: makePayload("TITLE"),
        description: makePayload("DESC"),
        checkCommand: makePayload("CHECK"),
        linkedSpecSections: ["Docs"],
      },
      agentsMd: makePayload("AGENTS"),
      specMd: `## Docs\n${makePayload("SPEC")}`,
      reviewNotes: makePayload("NOTES"),
      template: baseTemplate,
    });

    for (const tag of ["CODE", "TITLE", "DESC", "CHECK", "AGENTS", "SPEC", "NOTES"]) {
      expect(res.prompt).toContain(makePayload(tag));
    }
  });

  it("enforces AGENTS (20k), per-section (12k), and total sections (40k) truncation limits", () => {
    const bigAgents = "A".repeat(25_000);
    const s1 = "1".repeat(15_000);
    const s2 = "2".repeat(11_000);
    const s3 = "3".repeat(11_000);
    const s4 = "4".repeat(11_000);
    const specMd = [
      `## S1\n${s1}`,
      `## S2\n${s2}`,
      `## S3\n${s3}`,
      `## S4\n${s4}`,
    ].join("\n");

    const res = buildTaskPrompt({
      task: {
        code: "T1",
        title: "Limits",
        description: "",
        checkCommand: "",
        linkedSpecSections: ["S1", "S2", "S3", "S4"],
      },
      agentsMd: bigAgents,
      specMd,
      reviewNotes: null,
      template: "{{AGENTS}}\n{{SPEC_SECTIONS}}",
    });

    // S1 is 15006 chars -> cut to 12000; S2 (~11006) + S3 (~11006) = 34012; S4 (~11006) exceeds 40000 -> cut
    expect(res.truncated).toEqual(["AGENTS.md", "S1", "S4"]);
    expect(res.prompt).toContain("truncated AGENTS.md");
    expect(res.prompt).toContain("truncated S1");
    expect(res.prompt).toContain("truncated S4");
  });

  it("records missing sections when specMd is null", () => {
    const res = buildTaskPrompt({
      task: {
        code: "T1",
        title: "No spec",
        description: "",
        checkCommand: "",
        linkedSpecSections: ["SPEC#Docs"],
      },
      agentsMd: null,
      specMd: null,
      reviewNotes: null,
      template: "{{SPEC_SECTIONS}}",
    });

    expect(res.missingSections).toEqual(["SPEC#Docs"]);
    expect(res.prompt).toContain("SPEC#Docs");
  });
});

describe("buildDocsIndex and taskSubgraph", () => {
  it("builds nodes, edges, backlinks, and warnings using Maps safely", () => {
    const specText = [
      "# Spec",
      "## Docs",
      "See [[constructor]] and [[__proto__#toString]].",
      "### Sub",
      "#### Deep",
      "## Unused",
      "Nobody links here.",
      "## constructor",
      "Reserved-name heading.",
    ].join("\n");

    const protoText = [
      "# Proto Doc",
      "## toString",
      "Links to [[spec.md#Docs]] and [[MissingDoc]] and [[SPEC#NoSuchHeading]].",
    ].join("\n");

    const index = buildDocsIndex({
      docs: [
        { name: "SPEC.md", path: "docs/SPEC.md", text: specText, updatedAt: "2026-12-10T00:00:00Z" },
        { name: "__proto__", path: "docs/__proto__.md", text: protoText, updatedAt: "2026-12-01T00:00:00Z" },
        { name: "constructor", path: "docs/constructor.md", text: "# Constructor\n", updatedAt: null },
      ],
      tasks: [
        {
          code: "T1",
          title: "Docs task",
          linkedSpecSections: ["SPEC#Docs", "SPEC#constructor"],
          milestoneCode: "M1",
          createdAt: "2026-12-05T00:00:00Z",
        },
        {
          code: "T2",
          title: "Also docs",
          linkedSpecSections: ["Docs"],
          milestoneCode: "M1",
          createdAt: "2026-12-15T00:00:00Z",
        },
        {
          code: "T3",
          title: "No spec",
          linkedSpecSections: [],
          milestoneCode: "M1",
          createdAt: "2026-02-30",
        },
        {
          code: "T4",
          title: "Bad date & broken link",
          linkedSpecSections: ["SPEC#DoesNotExist"],
          milestoneCode: "M1",
          createdAt: "not-a-date",
        },
      ],
    });

    // Only levels 1-3 headings become nodes (#### Deep is excluded).
    const headingTexts = [...index.nodes.values()]
      .filter((n) => n.kind === "heading")
      .map((n) => n.text);
    expect(headingTexts).toContain("Docs");
    expect(headingTexts).toContain("Sub");
    expect(headingTexts).toContain("constructor");
    expect(headingTexts).not.toContain("Deep");

    // Backlinks per doc & heading.
    const specDocNode = index.nodes.get("doc:docs/spec");
    expect(specDocNode?.kind).toBe("doc");
    const specDocBacklinks = index.backlinks.docs.get("doc:docs/spec") ?? [];
    expect(specDocBacklinks.some((b) => b.source === "__proto__" && b.line === 3)).toBe(true);
    expect(specDocBacklinks.some((b) => b.source === "T1" && b.line === null)).toBe(true);

    const docsHeadingBacklinks = index.backlinks.headings.get("heading:docs/spec#docs") ?? [];
    expect(docsHeadingBacklinks.map((b) => b.source)).toEqual(["__proto__", "T1", "T2"]);

    // Warnings check.
    const brokenTargets = index.warnings.filter((w) => w.kind === "broken-link").map((w) => w.target);
    expect(brokenTargets).toEqual(["MissingDoc", "SPEC#NoSuchHeading", "SPEC#DoesNotExist"]);

    const unusedSections = index.warnings
      .filter((w) => w.kind === "section-without-task")
      .map((w) => w.heading);
    expect(unusedSections).toEqual(["Unused"]);

    const noSpecTasks = index.warnings
      .filter((w) => w.kind === "task-without-spec")
      .map((w) => w.taskCode);
    expect(noSpecTasks).toEqual(["T3"]);

    const olderTasks = index.warnings
      .filter((w) => w.kind === "task-older-than-doc")
      .map((w) => w.taskCode);
    expect(olderTasks).toEqual(["T1"]);

    // taskSubgraph for T1: T1, Docs & constructor sections, SPEC doc, and __proto__ + T2 as otherSources.
    const sub = taskSubgraph(index, "T1");
    expect(sub.task?.code).toBe("T1");
    expect(sub.sections.map((s) => s.text)).toEqual(["Docs", "constructor"]);
    expect(sub.docs.map((d) => d.name)).toEqual(["SPEC.md"]);
    expect(sub.otherSources.map((o) => (o.kind === "doc" ? o.name : o.code))).toEqual([
      "__proto__",
      "T2",
    ]);

    expect(taskSubgraph(index, "unknown").task).toBeNull();
  });

  it("handles duplicate headings without colliding node IDs", () => {
    const index = buildDocsIndex({
      docs: [
        {
          name: "SPEC.md",
          path: "docs/SPEC.md",
          text: "## Setup\nFirst\n## Setup\nSecond\n",
          updatedAt: null,
        },
      ],
      tasks: [
        {
          code: "T1",
          title: "Use setup",
          linkedSpecSections: ["SPEC#Setup"],
          milestoneCode: "M1",
          createdAt: null,
        },
      ],
    });

    const setupNodes = [...index.nodes.values()].filter(
      (n) => n.kind === "heading" && n.text === "Setup",
    );
    expect(setupNodes).toHaveLength(2);
    expect(new Set(setupNodes.map((n) => n.id)).size).toBe(2);
  });

  it("reads zoneless ISO/SQLite timestamps as UTC under non-UTC TZ and ignores non-ISO dates", () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "Asia/Manila";
    try {
      const noWarn = buildDocsIndex({
        docs: [
          {
            name: "SPEC.md",
            path: "docs/SPEC.md",
            text: "## Docs\nBody\n",
            updatedAt: "2026-12-16T05:00:00.000Z",
          },
        ],
        tasks: [
          {
            code: "T1",
            title: "SQLite UTC timestamp",
            linkedSpecSections: ["SPEC#Docs"],
            milestoneCode: "M1",
            createdAt: "2026-12-16 06:00:00",
          },
        ],
      });
      expect(noWarn.warnings.filter((w) => w.kind === "task-older-than-doc")).toEqual([]);

      const withWarn = buildDocsIndex({
        docs: [
          {
            name: "SPEC.md",
            path: "docs/SPEC.md",
            text: "## Docs\nBody\n",
            updatedAt: "2026-12-16T07:00:00.000Z",
          },
        ],
        tasks: [
          {
            code: "T1",
            title: "SQLite UTC timestamp",
            linkedSpecSections: ["SPEC#Docs"],
            milestoneCode: "M1",
            createdAt: "2026-12-16 06:00:00",
          },
        ],
      });
      const older = withWarn.warnings
        .filter((w) => w.kind === "task-older-than-doc")
        .map((w) => w.taskCode);
      expect(older).toEqual(["T1"]);

      const nonIsoAndOffset = buildDocsIndex({
        docs: [
          {
            name: "SPEC.md",
            path: "docs/SPEC.md",
            text: "## Docs\nBody\n",
            updatedAt: "2026-12-16T14:30:00+08:00",
          },
          {
            name: "OTHER.md",
            path: "docs/OTHER.md",
            text: "## Other\nBody\n",
            updatedAt: "12/16/2026",
          },
        ],
        tasks: [
          {
            code: "T2",
            title: "Offset comparison",
            linkedSpecSections: ["SPEC#Docs", "OTHER#Other"],
            milestoneCode: "M1",
            createdAt: "2026-12-16 06:00:00",
          },
          {
            code: "T3",
            title: "Non-ISO createdAt",
            linkedSpecSections: ["SPEC#Docs"],
            milestoneCode: "M1",
            createdAt: "Dec 16, 2026",
          },
        ],
      });
      expect(
        nonIsoAndOffset.warnings
          .filter((w) => w.kind === "task-older-than-doc")
          .map((w) => w.taskCode),
      ).toEqual(["T2"]);
    } finally {
      if (prevTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTz;
      }
    }
  });
});

describe("repo docs/PLAN.md and docs/SPEC.md", () => {
  it("resolves every [[SPEC#...]] wikilink in docs/PLAN.md against docs/SPEC.md", () => {
    const planMd = readFileSync(resolve(repoRoot, "docs/PLAN.md"), "utf8");
    const specMd = readFileSync(resolve(repoRoot, "docs/SPEC.md"), "utf8");

    const links = parseWikilinks(planMd);
    const specLinks = links.filter((l) => l.doc.toLowerCase() === "spec");
    expect(specLinks.length).toBeGreaterThan(20);

    for (const link of specLinks) {
      expect(link.heading, `Expected heading on [[SPEC#...]] at line ${link.line}`).not.toBeNull();
      const section = findSection(specMd, link.heading!);
      expect(section, `Unresolved link [[${link.doc}#${link.heading}]] at line ${link.line}`).not.toBeNull();
    }

    const index = buildDocsIndex({
      docs: [
        { name: "SPEC.md", path: "docs/SPEC.md", text: specMd, updatedAt: null },
        { name: "PLAN.md", path: "docs/PLAN.md", text: planMd, updatedAt: null },
      ],
      tasks: [],
    });

    expect(index.warnings.filter((w) => w.kind === "broken-link")).toEqual([]);
  });
});
