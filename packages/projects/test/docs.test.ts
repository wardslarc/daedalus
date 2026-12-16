import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, projects, tasks, type DaedalusDb } from "@daedalus/db";
import {
  DocsReadError,
  getProjectDocsIndex,
  listProjectDocs,
  parseGitLogDocDates,
  readRepoDocSafe,
} from "../src/docs.js";

function gitCmd(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(cwd: string): void {
  gitCmd(cwd, "init", "--initial-branch=main");
  gitCmd(cwd, "config", "user.name", "Test");
  gitCmd(cwd, "config", "user.email", "test@example.com");
}

describe("project docs reader and index (T7.2)", () => {
  let root: string;
  let dbDir: string;
  let db: DaedalusDb;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "daedalus-docs-test-"));
    dbDir = mkdtempSync(join(tmpdir(), "daedalus-docs-db-"));
    db = openDb(join(dbDir, "test.db"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  it("readRepoDocSafe reads allowlisted docs and returns exists:false for missing ones", () => {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "# Agent guide\n", "utf8");
    writeFileSync(join(root, "docs", "SPEC.md"), "# Spec\n\n## Alpha\nHello\n", "utf8");

    const agents = readRepoDocSafe(root, "AGENTS.md");
    expect(agents.exists).toBe(true);
    expect(agents.content).toBe("# Agent guide\n");
    expect(typeof agents.updatedAt).toBe("string");

    const spec = readRepoDocSafe(root, "docs/SPEC.md");
    expect(spec.exists).toBe(true);
    expect(spec.content).toContain("## Alpha");

    const missing = readRepoDocSafe(root, "docs/MISSING.md");
    expect(missing).toEqual({ exists: false, content: null, updatedAt: null });
  });

  it("readRepoDocSafe rejects symlinks, traversal, non-allowlisted root files, and .env*", () => {
    mkdirSync(join(root, "docs"), { recursive: true });
    const outsideDir = mkdtempSync(join(tmpdir(), "daedalus-outside-"));
    try {
      const secretFile = join(outsideDir, "secret.md");
      writeFileSync(secretFile, "secret", "utf8");
      symlinkSync(secretFile, join(root, "docs", "EVIL.md"));

      expect(() => readRepoDocSafe(root, "docs/EVIL.md")).toThrow(DocsReadError);
      expect(() => readRepoDocSafe(root, "../outside/secret.md")).toThrow(DocsReadError);
      expect(() => readRepoDocSafe(root, "docs/../AGENTS.md")).toThrow(DocsReadError);
      expect(() => readRepoDocSafe(root, ".env")).toThrow(DocsReadError);
      expect(() => readRepoDocSafe(root, "docs/.env.local")).toThrow(DocsReadError);
      expect(() => readRepoDocSafe(root, "package.json")).toThrow(DocsReadError);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("listProjectDocs discovers root and nested docs, skips symlinks, and sorts deterministically", async () => {
    mkdirSync(join(root, "docs", "decisions"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# Readme\n", "utf8");
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n", "utf8");
    writeFileSync(join(root, "docs", "PLAN.md"), "# Plan\n", "utf8");
    writeFileSync(join(root, "docs", "SPEC.md"), "# Spec\n", "utf8");
    writeFileSync(join(root, "docs", "decisions", "0001-init.md"), "# ADR 1\n", "utf8");
    symlinkSync(join(root, "AGENTS.md"), join(root, "docs", "LINKED.md"));

    const { docs, skipped } = await listProjectDocs(root);
    expect(docs.map((d) => d.path)).toEqual([
      "docs/SPEC.md",
      "docs/PLAN.md",
      "AGENTS.md",
      "README.md",
      "docs/decisions/0001-init.md",
    ]);
    expect(docs.map((d) => d.name)).toEqual([
      "SPEC",
      "PLAN",
      "AGENTS",
      "README",
      "decisions/0001-init",
    ]);
    expect(docs.every((d) => d.updatedAt === null)).toBe(true);
    expect(skipped).toEqual([
      expect.objectContaining({
        path: "docs/LINKED.md",
        reason: "unsafe",
      }),
    ]);
  });

  it("getProjectDocsIndex computes backlinks, warnings, and per-task subgraphs", async () => {
    initGitRepo(root);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(
      join(root, "docs", "SPEC.md"),
      [
        "# Spec",
        "",
        "## Linked Section",
        "Covered by T1.1.",
        "",
        "## Unlinked Section",
        "No task points here.",
        "",
        "Broken reference: [[MISSING#Nowhere]]",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "docs", "NOTES.md"),
      "# Notes\nSee [[SPEC#Linked Section]].\n",
      "utf8",
    );
    gitCmd(root, "add", ".");
    gitCmd(root, "commit", "-m", "add spec and notes");

    const [proj] = db
      .insert(projects)
      .values({
        name: "Docs Index Test",
        localPath: root,
        profile: "personal",
      })
      .returning()
      .all();

    db.insert(tasks)
      .values([
        {
          projectId: proj!.id,
          code: "T1.1",
          title: "Implement linked section",
          status: "queued",
          milestoneCode: "M1",
          linkedSpecSections: ["Linked Section"],
          createdAt: "2020-01-01T00:00:00.000Z",
        },
        {
          projectId: proj!.id,
          code: "T1.2",
          title: "Task without spec",
          status: "queued",
          milestoneCode: "M1",
          linkedSpecSections: [],
          createdAt: "2099-01-01T00:00:00.000Z",
        },
      ])
      .run();

    const idx = await getProjectDocsIndex(db, proj!.id, root, "T1.1");
    expect(idx.docs).toHaveLength(2);
    expect(idx.tasks).toHaveLength(2);

    const warningKinds = new Set(idx.warnings.map((w) => w.kind));
    expect(warningKinds.has("broken-link")).toBe(true);
    expect(warningKinds.has("section-without-task")).toBe(true);
    expect(warningKinds.has("task-without-spec")).toBe(true);
    expect(warningKinds.has("task-older-than-doc")).toBe(true);

    // Backlinks to SPEC#Linked Section include both T1.1 and NOTES
    const specHeadingBacklinks = idx.backlinks.headings["heading:docs/spec#linked section"] ?? [];
    expect(specHeadingBacklinks.map((b) => b.source)).toEqual(
      expect.arrayContaining(["T1.1", "NOTES"]),
    );

    // Subgraph for T1.1 includes T1.1, Linked Section, SPEC, and NOTES
    expect(idx.taskSubgraph?.task?.code).toBe("T1.1");
    expect(idx.taskSubgraph?.sections.map((s) => s.text)).toEqual(["Linked Section"]);
    expect(idx.taskSubgraph?.otherSources.map((s) => s.id)).toContain("doc:docs/notes");
  });

  it("uses one git log call for commit dates, sets uncommitted docs to null, and skips git when includeDates is false", async () => {
    initGitRepo(root);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "# Agents v1\n", "utf8");
    writeFileSync(join(root, "docs", "SPEC.md"), "# Spec v1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "initial docs"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2025-01-10T10:00:00Z",
        GIT_COMMITTER_DATE: "2025-01-10T10:00:00Z",
      },
    });

    // Update SPEC.md later without touching AGENTS.md, then add an uncommitted draft doc
    writeFileSync(join(root, "docs", "SPEC.md"), "# Spec v2\n", "utf8");
    execFileSync("git", ["add", "docs/SPEC.md"], { cwd: root });
    execFileSync("git", ["commit", "-m", "update spec"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2025-02-20T12:30:00Z",
        GIT_COMMITTER_DATE: "2025-02-20T12:30:00Z",
      },
    });
    writeFileSync(join(root, "docs", "UNCOMMITTED.md"), "# Uncommitted\n", "utf8");

    let gitCalls = 0;
    const { execGit } = await import("@daedalus/git");
    const countingExecGit: typeof execGit = async (args, options) => {
      gitCalls += 1;
      return execGit(args, options);
    };

    const withDates = await listProjectDocs(root, { execGit: countingExecGit });
    expect(gitCalls).toBe(1);
    const byPath = new Map(withDates.docs.map((d) => [d.path, d.updatedAt]));
    expect(byPath.get("docs/SPEC.md")).toMatch(/^2025-02-20T12:30:00/);
    expect(byPath.get("AGENTS.md")).toMatch(/^2025-01-10T10:00:00/);
    expect(byPath.get("docs/UNCOMMITTED.md")).toBeNull();

    // Skipping git dates for quick switcher search must make 0 git calls
    gitCalls = 0;
    const withoutDates = await listProjectDocs(root, {
      includeDates: false,
      execGit: countingExecGit,
    });
    expect(gitCalls).toBe(0);
    expect(withoutDates.docs.every((d) => d.updatedAt === null)).toBe(true);
  });

  it("reports skipped files for too-large, too-many, and unsafe reasons", async () => {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "x".repeat(600 * 1024), "utf8");
    writeFileSync(join(root, "docs", ".env.md"), "SECRET=1\n", "utf8");
    symlinkSync(join(root, "docs", ".env.md"), join(root, "docs", "LINK.md"));

    // Exceed MAX_DOCS_COUNT (200)
    for (let i = 1; i <= 202; i++) {
      const num = String(i).padStart(3, "0");
      writeFileSync(join(root, "docs", `note-${num}.md`), `# Note ${num}\n`, "utf8");
    }

    const res = await listProjectDocs(root);
    expect(res.docs).toHaveLength(200);
    const reasons = new Map(res.skipped.map((s) => [s.path, s.reason]));
    expect(reasons.get("AGENTS.md")).toBe("too-large");
    expect(reasons.get("docs/.env.md")).toBe("unsafe");
    expect(reasons.get("docs/LINK.md")).toBe("unsafe");
    expect(res.skipped.filter((s) => s.reason === "too-many").length).toBe(2);
  });

  it("parseGitLogDocDates handles filenames with spaces and multiple commits safely", () => {
    const raw =
      "\x1e2025-03-01T09:00:00+00:00\x1f\ndocs/my notes.md\0AGENTS.md\0\0" +
      "\x1e2025-01-01T09:00:00+00:00\x1f\ndocs/my notes.md\0README.md\0\0";
    const parsed = parseGitLogDocDates(raw);
    expect(parsed.get("docs/my notes.md")).toBe("2025-03-01T09:00:00+00:00");
    expect(parsed.get("AGENTS.md")).toBe("2025-03-01T09:00:00+00:00");
    expect(parsed.get("README.md")).toBe("2025-01-01T09:00:00+00:00");
  });
});
