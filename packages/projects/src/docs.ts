import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join, sep } from "node:path";
import { eq } from "drizzle-orm";
import type { DaedalusDb } from "@daedalus/db";
import { tasks } from "@daedalus/db";
import {
  execGit as defaultExecGit,
  type ExecGitOptions,
  type ExecGitResult,
} from "@daedalus/git";
import {
  buildDocsIndex,
  parseHeadings,
  parseWikilinks,
  taskSubgraph,
  type Backlink,
  type DocInput,
  type DocsEdge,
  type DocsNode,
  type DocsWarning,
  type Heading,
  type TaskInput,
  type TaskSubgraph,
  type Wikilink,
} from "@daedalus/core/docs";

const MAX_DOC_BYTES = 512 * 1024;
const MAX_DOCS_WALK_DEPTH = 4;
const MAX_DOCS_COUNT = 200;

const ROOT_DOC_ALLOWLIST = new Set(["AGENTS.md", "CLAUDE.md", "README.md"]);
const PRIORITY_DOCS = [
  "docs/SPEC.md",
  "docs/PLAN.md",
  "docs/INTAKE.md",
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
];

export class DocsReadError extends Error {
  override name = "DocsReadError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type ProjectDocEntry = {
  id: string;
  name: string;
  path: string;
  text: string;
  updatedAt: string | null;
  headings: Heading[];
  wikilinks: Wikilink[];
};

export type ProjectDocsTaskEntry = {
  id: string;
  code: string;
  title: string;
  status: string;
  milestoneCode: string;
  linkedSpecSections: string[];
  createdAt: string | null;
};

export type DocSkipReason = "too-large" | "too-many" | "unsafe";

export type SkippedDoc = {
  path: string;
  reason: DocSkipReason;
  detail: string;
};

export type ListProjectDocsOptions = {
  includeDates?: boolean;
  execGit?: (args: string[], options: ExecGitOptions) => Promise<ExecGitResult>;
};

export type ListProjectDocsResult = {
  docs: DocInput[];
  skipped: SkippedDoc[];
};

export type ProjectDocsInfo = {
  docs: ProjectDocEntry[];
  skipped: SkippedDoc[];
  tasks: ProjectDocsTaskEntry[];
  nodes: DocsNode[];
  edges: DocsEdge[];
  backlinks: {
    docs: Record<string, Backlink[]>;
    headings: Record<string, Backlink[]>;
  };
  warnings: DocsWarning[];
  taskSubgraph: TaskSubgraph | null;
};

function normalizeAndValidateRelPath(relPath: string): string[] {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new DocsReadError("Document path must be a non-empty string.", 400);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(relPath)) {
    throw new DocsReadError("Document path cannot contain control characters.", 400);
  }
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized.startsWith("/")) {
    throw new DocsReadError("Document path must be relative.", 400);
  }
  const parts = normalized.split("/");
  if (parts.some((p) => p.length === 0 || p === "." || p === "..")) {
    throw new DocsReadError(`Invalid document path: ${relPath}`, 400);
  }
  const fileName = parts[parts.length - 1]!;
  if (fileName.toLowerCase().startsWith(".env")) {
    throw new DocsReadError("Reading .env* files is forbidden.", 403);
  }

  if (parts.length === 1) {
    if (!ROOT_DOC_ALLOWLIST.has(fileName)) {
      throw new DocsReadError(`Document path is not allowlisted: ${relPath}`, 400);
    }
    return parts;
  }

  if (parts[0] !== "docs" || !fileName.toLowerCase().endsWith(".md")) {
    throw new DocsReadError(`Document path must be under docs/ and end with .md: ${relPath}`, 400);
  }

  return parts;
}

/**
 * Safely read an allowlisted markdown document inside a project's root folder.
 * Never follows symlinks, rejects path traversal and .env* files, and enforces size limits.
 */
export function readRepoDocSafe(
  root: string,
  relPath: string,
): { exists: boolean; content: string | null; updatedAt: string | null } {
  const parts = normalizeAndValidateRelPath(relPath);
  if (!existsSync(root)) {
    return { exists: false, content: null, updatedAt: null };
  }
  const realRoot = realpathSync(root);

  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    let st: Stats | null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (!st) return { exists: false, content: null, updatedAt: null };
    if (st.isSymbolicLink()) {
      throw new DocsReadError(`Symlink detected in path for ${relPath}.`, 400);
    }
    if (!st.isDirectory()) {
      throw new DocsReadError(`Path segment is not a directory for ${relPath}.`, 400);
    }
    const realDir = realpathSync(cur);
    if (!realDir.startsWith(realRoot + sep)) {
      throw new DocsReadError(`Path escapes repo root: ${relPath}`, 400);
    }
  }

  const filePath = join(cur, parts[parts.length - 1]!);
  let fileSt: Stats | null;
  try {
    fileSt = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, content: null, updatedAt: null };
    }
    throw err;
  }
  if (fileSt.isSymbolicLink()) {
    throw new DocsReadError(`Symlink detected for ${relPath}.`, 400);
  }
  if (!fileSt.isFile()) {
    throw new DocsReadError(`${relPath} is not a regular file.`, 400);
  }

  const realFile = realpathSync(filePath);
  if (!realFile.startsWith(realRoot + sep)) {
    throw new DocsReadError(`${relPath} escapes repo root.`, 400);
  }

  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fdSt = fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new DocsReadError(`${relPath} is not a regular file.`, 400);
    }
    if (fdSt.nlink > 1) {
      throw new DocsReadError(`Hardlink detected for ${relPath}.`, 400);
    }
    if (fdSt.size > MAX_DOC_BYTES) {
      throw new DocsReadError(`${relPath} exceeds maximum allowed size (512 KiB).`, 413);
    }
    const content = readFileSync(fd, "utf8");
    const updatedAt = fdSt.mtime.toISOString();
    return { exists: true, content, updatedAt };
  } finally {
    closeSync(fd);
  }
}

function docNameFromRelPath(relPath: string): string {
  let name = relPath;
  if (name.startsWith("docs/")) {
    name = name.slice("docs/".length);
  }
  if (name.toLowerCase().endsWith(".md")) {
    name = name.slice(0, -3);
  }
  return name;
}

function lstatSafe(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Parses `git log --format=%x1e%cI%x1f --name-only -z` stdout safely into a map
 * of relative path -> ISO-8601 committer date of the most recent commit touching that file.
 */
export function parseGitLogDocDates(stdout: string, targetPaths?: ReadonlySet<string>): Map<string, string> {
  const dates = new Map<string, string>();
  if (!stdout) return dates;

  const records = stdout.split("\x1e");
  for (const record of records) {
    if (!record) continue;
    const sepIdx = record.indexOf("\x1f");
    if (sepIdx === -1) continue;
    const dateStr = record.slice(0, sepIdx).trim();
    if (!dateStr) continue;

    const rest = record.slice(sepIdx + 1).replace(/^[\r\n\0]+/, "");
    const fileEntries = rest.split("\0");
    for (const rawPath of fileEntries) {
      const filePath = rawPath.replace(/^[\r\n]+/, "");
      if (!filePath) continue;
      if (targetPaths && !targetPaths.has(filePath)) continue;
      if (!dates.has(filePath)) {
        dates.set(filePath, dateStr);
        if (targetPaths && dates.size >= targetPaths.size) {
          return dates;
        }
      }
    }
  }
  return dates;
}

async function readDocCommitDates(
  root: string,
  paths: readonly string[],
  runGit: (args: string[], options: ExecGitOptions) => Promise<ExecGitResult>,
): Promise<Map<string, string>> {
  if (paths.length === 0) return new Map();
  try {
    const res = await runGit(
      ["-c", "core.quotePath=false", "log", "--format=%x1e%cI%x1f", "--name-only", "-z", "--", ...paths],
      { cwd: root, rawStdout: true },
    );
    return parseGitLogDocDates(res.stdout, new Set(paths));
  } catch {
    // Non-git directories or empty repos with no commits return null updatedAt for all docs
    return new Map();
  }
}

/**
 * Lists and safely reads project markdown docs (AGENTS.md, CLAUDE.md, README.md, docs/**\/*.md).
 * Populates each file's `updatedAt` from the latest git commit touching it (null when uncommitted),
 * unless `includeDates: false` is passed, and reports any skipped paths with reasons.
 */
export async function listProjectDocs(
  root: string,
  opts?: ListProjectDocsOptions,
): Promise<ListProjectDocsResult> {
  if (!existsSync(root)) return { docs: [], skipped: [] };
  const realRoot = realpathSync(root);
  const found: DocInput[] = [];
  const skipped: SkippedDoc[] = [];

  const recordSkip = (path: string, reason: DocSkipReason, detail: string): void => {
    if (skipped.length >= MAX_DOCS_COUNT) return;
    skipped.push({ path, reason, detail });
  };

  const tryAddDoc = (relPath: string): void => {
    if (found.length >= MAX_DOCS_COUNT) {
      if (lstatSafe(join(root, relPath)) !== null) {
        recordSkip(
          relPath,
          "too-many",
          `Skipped after reaching maximum of ${MAX_DOCS_COUNT} documents.`,
        );
      }
      return;
    }
    try {
      const res = readRepoDocSafe(root, relPath);
      if (res.exists && res.content !== null) {
        found.push({
          name: docNameFromRelPath(relPath),
          path: relPath,
          text: res.content,
          updatedAt: null,
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const reason: DocSkipReason = err instanceof DocsReadError && err.status === 413 ? "too-large" : "unsafe";
      recordSkip(relPath, reason, detail);
    }
  };

  for (const rootDoc of ROOT_DOC_ALLOWLIST) {
    tryAddDoc(rootDoc);
  }

  const docsDir = join(root, "docs");
  const docsStat = lstatSafe(docsDir);
  if (docsStat) {
    if (docsStat.isSymbolicLink()) {
      recordSkip("docs", "unsafe", "docs directory is a symlink.");
    } else if (docsStat.isDirectory()) {
      const realDocs = realpathSync(docsDir);
      if (!realDocs.startsWith(realRoot + sep)) {
        recordSkip("docs", "unsafe", "docs directory escapes repo root.");
      } else {
        const walk = (absDir: string, relDir: string, depth: number): void => {
          if (depth > MAX_DOCS_WALK_DEPTH) {
            recordSkip(
              relDir,
              "unsafe",
              `Directory exceeds maximum walk depth (${MAX_DOCS_WALK_DEPTH}).`,
            );
            return;
          }
          let entries;
          try {
            entries = readdirSync(absDir, { withFileTypes: true });
          } catch (err) {
            recordSkip(relDir, "unsafe", err instanceof Error ? err.message : String(err));
            return;
          }
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            const childRel = `${relDir}/${entry.name}`;
            if (entry.name.toLowerCase().startsWith(".env")) {
              recordSkip(childRel, "unsafe", "Reading .env* files is forbidden.");
              continue;
            }
            if (entry.name.startsWith(".")) {
              continue;
            }
            const childAbs = join(absDir, entry.name);
            const childSt = lstatSafe(childAbs);
            if (!childSt) continue;
            if (childSt.isSymbolicLink()) {
              if (entry.name.toLowerCase().endsWith(".md") || !entry.name.includes(".")) {
                recordSkip(childRel, "unsafe", `Symlink detected for ${childRel}.`);
              }
              continue;
            }

            if (childSt.isDirectory()) {
              const realChild = realpathSync(childAbs);
              if (!realChild.startsWith(realRoot + sep)) {
                recordSkip(childRel, "unsafe", `${childRel} escapes repo root.`);
              } else {
                walk(childAbs, childRel, depth + 1);
              }
            } else if (entry.name.toLowerCase().endsWith(".md")) {
              if (!childSt.isFile()) {
                recordSkip(childRel, "unsafe", `${childRel} is not a regular file.`);
              } else {
                tryAddDoc(childRel);
              }
            }
          }
        };

        walk(docsDir, "docs", 1);
      }
    }
  }

  const priorityIndex = new Map(PRIORITY_DOCS.map((p, idx) => [p, idx]));
  found.sort((a, b) => {
    const pa = priorityIndex.get(a.path);
    const pb = priorityIndex.get(b.path);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return a.path.localeCompare(b.path);
  });
  skipped.sort((a, b) => a.path.localeCompare(b.path));

  if (opts?.includeDates !== false && found.length > 0) {
    const dateMap = await readDocCommitDates(
      root,
      found.map((d) => d.path),
      opts?.execGit ?? defaultExecGit,
    );
    for (const doc of found) {
      doc.updatedAt = dateMap.get(doc.path) ?? null;
    }
  }

  return { docs: found, skipped };
}

/**
 * Builds the project's docs index (nodes, edges, backlinks, warnings, skipped files, and optional task subgraph).
 */
export async function getProjectDocsIndex(
  db: DaedalusDb,
  projectId: number,
  projectRoot: string,
  taskCode?: string,
): Promise<ProjectDocsInfo> {
  const { docs, skipped } = await listProjectDocs(projectRoot);
  const taskRows = db.select().from(tasks).where(eq(tasks.projectId, projectId)).all();

  const taskInputs: TaskInput[] = taskRows.map((row) => ({
    code: row.code,
    title: row.title,
    linkedSpecSections: Array.isArray(row.linkedSpecSections) ? row.linkedSpecSections : [],
    milestoneCode: row.milestoneCode ?? "",
    createdAt: row.createdAt ?? null,
  }));

  const index = buildDocsIndex({ docs, tasks: taskInputs });

  const docNodeIdByPath = new Map<string, string>();
  for (const node of index.nodes.values()) {
    if (node.kind === "doc") {
      docNodeIdByPath.set(node.path, node.id);
    }
  }

  const docEntries: ProjectDocEntry[] = docs.map((d) => ({
    id: docNodeIdByPath.get(d.path) ?? `doc:${d.path.toLowerCase()}`,
    name: d.name,
    path: d.path,
    text: d.text,
    updatedAt: d.updatedAt,
    headings: parseHeadings(d.text),
    wikilinks: parseWikilinks(d.text),
  }));

  const taskEntries: ProjectDocsTaskEntry[] = taskRows.map((row) => ({
    id: `task:${row.code}`,
    code: row.code,
    title: row.title,
    status: row.status,
    milestoneCode: row.milestoneCode ?? "",
    linkedSpecSections: Array.isArray(row.linkedSpecSections) ? row.linkedSpecSections : [],
    createdAt: row.createdAt ?? null,
  }));

  const selectedTaskSubgraph =
    typeof taskCode === "string" && taskCode.trim().length > 0
      ? taskSubgraph(index, taskCode.trim())
      : null;

  return {
    docs: docEntries,
    skipped,
    tasks: taskEntries,
    nodes: [...index.nodes.values()],
    edges: index.edges,
    backlinks: {
      docs: Object.fromEntries(index.backlinks.docs),
      headings: Object.fromEntries(index.backlinks.headings),
    },
    warnings: index.warnings,
    taskSubgraph: selectedTaskSubgraph,
  };
}
