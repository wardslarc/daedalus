/**
 * Change requests (T6.7, SPEC#Change requests, ADR 0026).
 * Server-state CRs, read-only Claude impact analysis in a detached worktree,
 * owner decisions, CR tasks, markdown record rendering, and release gate line.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DaedalusDb } from "@daedalus/db";
import {
  changeRequests,
  gateFindings,
  projects,
  providers as providersTable,
  shapingState,
  tasks,
  type ChangeRequestImpact,
  type GateCheckResult,
} from "@daedalus/db";
import {
  addDetachedWorktree as defaultAddDetachedWorktree,
  execGit,
  removeWorktree as defaultRemoveWorktree,
} from "@daedalus/git";
import { redact, type AgentEvent, type AgentSession, type ProviderEntry, type SessionProject } from "@daedalus/providers";
import { ParseError } from "./cross-review.js";
import {
  isFixTaskFinishedOrMissing,
  isGateFindingConfirmedHighOrCritical,
  refreshVerifyStage,
} from "./release-gate.js";
import { writeShapingDoc } from "./shaping.js";

export type ChangeRequestSource = "chat" | "changes" | "uat" | "gate-finding";
export type ChangeRequestStatus = "new" | "next" | "rejected" | "accepted-current" | "applied";
export type ChangeRequestDecision = "next" | "reject" | "into-current";

export class ChangeRequestError extends Error {
  override name = "ChangeRequestError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type CreateChangeRequestInput = {
  title: string;
  what: string;
  why?: string;
  askedBy: string;
  source?: ChangeRequestSource;
};

export type DecideChangeRequestInput = {
  decision: ChangeRequestDecision;
  reason?: string;
  clientApprovedBy?: string;
  clientApprovedOn?: string;
};

export type AddChangeRequestTaskInput = {
  title: string;
  description: string;
  checkCommand: string;
};

export type ChangeRequestWithTasks = typeof changeRequests.$inferSelect & {
  tasks: Array<typeof tasks.$inferSelect>;
};

export type ChangeRequestDeps = {
  db: DaedalusDb;
  dataDir: string;
  sessions: {
    start: (
      project: SessionProject,
      providerId: string,
      opts?: { permissionPolicy?: "ask-owner" | "read-only" },
    ) => Promise<
      Pick<AgentSession, "startedAt" | "prompt" | "stop"> & {
        id: string;
        cancel?: () => Promise<void>;
        onEvent?: (listener: (e: AgentEvent) => void) => () => void;
      }
    >;
  };
  providers?: readonly ProviderEntry[];
  gitOps?: {
    execGit?: typeof execGit;
    addDetachedWorktree?: typeof defaultAddDetachedWorktree;
    removeWorktree?: typeof defaultRemoveWorktree;
  };
  now?: () => string;
  impactTimeoutMs?: number;
};

type ImpactSession = Pick<AgentSession, "startedAt" | "prompt" | "stop"> & {
  id: string;
  cancel?: () => Promise<void>;
  onEvent?: (listener: (e: AgentEvent) => void) => () => void;
};

type ActiveImpactRun = {
  crId: number;
  projectId: number;
  worktreeDir: string;
  repoDir: string;
  stopRequested: boolean;
  promise: Promise<void>;
  getSession: () => ImpactSession | null;
};

const activeImpactRuns = new Map<number, ActiveImpactRun>();

// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertNoDisallowedControlChars(value: string, label: string): void {
  if (DISALLOWED_CONTROL_RE.test(value)) {
    throw new ChangeRequestError(`${label} cannot contain control characters.`, 400);
  }
}

function validateSingleLineText(
  raw: unknown,
  label: string,
  minLen: number,
  maxLen: number,
): string {
  if (typeof raw !== "string") {
    throw new ChangeRequestError(`${label} must be a string.`, 400);
  }
  const trimmed = raw.replace(/[\r\n]+/g, " ").trim();
  assertNoDisallowedControlChars(trimmed, label);
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ChangeRequestError(
      `${label} must be between ${minLen} and ${maxLen} characters.`,
      400,
    );
  }
  return trimmed;
}

function validateMultiLineText(
  raw: unknown,
  label: string,
  minLen: number,
  maxLen: number,
): string {
  if (raw === undefined || raw === null) {
    if (minLen === 0) return "";
    throw new ChangeRequestError(`${label} is required.`, 400);
  }
  if (typeof raw !== "string") {
    throw new ChangeRequestError(`${label} must be a string.`, 400);
  }
  const trimmed = raw.trim();
  assertNoDisallowedControlChars(trimmed, label);
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ChangeRequestError(
      `${label} must be between ${minLen} and ${maxLen} characters.`,
      400,
    );
  }
  return trimmed;
}

function validateSource(raw: unknown): ChangeRequestSource {
  if (raw === undefined || raw === null || raw === "") {
    return "changes";
  }
  if (raw === "chat" || raw === "changes" || raw === "uat" || raw === "gate-finding") {
    return raw;
  }
  throw new ChangeRequestError(
    "source must be one of 'chat', 'changes', 'uat', or 'gate-finding'.",
    400,
  );
}

function escapeInlineMarkdown(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\`*_[\]#<>])/g, "\\$1");
}

function safeFenceBlock(text: string): string {
  let maxRun = 2;
  const matches = text.match(/~+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  const fence = "~".repeat(maxRun + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * Pure markdown renderer for `docs/changes/CR-<n>.md`.
 * User-controlled text is escaped (inline) or fenced (multi-line) so it cannot break structure or form headings.
 */
export function renderChangeRequestMarkdown(
  cr: typeof changeRequests.$inferSelect,
  crTasks: Array<typeof tasks.$inferSelect> = [],
): string {
  const lines: string[] = [];
  lines.push(`# CR-${cr.number}: ${escapeInlineMarkdown(cr.title)}`);
  lines.push("");
  lines.push(`- **Status:** ${cr.status}`);
  lines.push(`- **Source:** ${cr.source}`);
  lines.push(`- **Asked by:** ${escapeInlineMarkdown(cr.askedBy)}`);
  lines.push(`- **Release:** ${cr.releaseVersion ? escapeInlineMarkdown(cr.releaseVersion) : "(none)"}`);
  lines.push(`- **Date:** ${cr.createdAt}`);
  if (cr.gateFindingId !== null) {
    lines.push(`- **Gate finding ID:** ${cr.gateFindingId}`);
  }
  lines.push("");

  lines.push("## What");
  lines.push("");
  lines.push(safeFenceBlock(cr.what));
  lines.push("");

  lines.push("## Why");
  lines.push("");
  lines.push(safeFenceBlock(cr.why || "(not specified)"));
  lines.push("");

  lines.push("## Impact");
  lines.push("");
  if (cr.impactStatus === "done" && cr.impact) {
    lines.push(`- **Estimated new tasks:** ${cr.impact.estimatedNewTasks}`);
    lines.push(
      `- **Spec sections:** ${
        cr.impact.specSections.length > 0
          ? cr.impact.specSections.map(escapeInlineMarkdown).join(", ")
          : "(none)"
      }`,
    );
    lines.push(
      `- **Tasks:** ${
        cr.impact.tasks.length > 0
          ? cr.impact.tasks.map((t) => `${escapeInlineMarkdown(t.code)} (${escapeInlineMarkdown(t.status)})`).join(", ")
          : "(none)"
      }`,
    );
    lines.push(
      `- **Mock screens:** ${
        cr.impact.mockScreens.length > 0
          ? cr.impact.mockScreens.map(escapeInlineMarkdown).join(", ")
          : "(none)"
      }`,
    );
    lines.push(
      `- **Shipped versions:** ${
        cr.impact.shippedVersions.length > 0
          ? cr.impact.shippedVersions.map(escapeInlineMarkdown).join(", ")
          : "(none)"
      }`,
    );
    lines.push("");
    lines.push(safeFenceBlock(cr.impact.summary));
  } else if (cr.impactStatus === "error") {
    lines.push(`Error: ${escapeInlineMarkdown(cr.impactError ?? "unknown error")}`);
  } else if (cr.impactStatus === "running") {
    lines.push("Impact analysis is running.");
  } else {
    lines.push("Not analysed yet.");
  }
  lines.push("");

  lines.push("## Decision");
  lines.push("");
  if (cr.decision) {
    lines.push(`- **Decision:** ${cr.decision}`);
    if (cr.decidedAt) {
      lines.push(`- **Decided at:** ${cr.decidedAt}`);
    }
    if (cr.clientApprovedBy) {
      lines.push(`- **Client approved by:** ${escapeInlineMarkdown(cr.clientApprovedBy)}`);
    }
    if (cr.clientApprovedAt) {
      lines.push(`- **Client approved on:** ${escapeInlineMarkdown(cr.clientApprovedAt)}`);
    }
    if (cr.reason) {
      lines.push("");
      lines.push(safeFenceBlock(cr.reason));
    }
  } else {
    lines.push("Pending owner decision.");
  }
  lines.push("");

  if (crTasks.length > 0) {
    lines.push("## CR Tasks");
    lines.push("");
    for (const t of crTasks) {
      lines.push(`- **${escapeInlineMarkdown(t.code)}** (${t.status}): ${escapeInlineMarkdown(t.title)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function writeChangeRequestFile(
  db: DaedalusDb,
  projectLocalPath: string,
  cr: typeof changeRequests.$inferSelect,
): void {
  if (!existsSync(projectLocalPath)) return;
  const crTasks = db
    .select()
    .from(tasks)
    .where(eq(tasks.changeRequestId, cr.id))
    .all();
  const content = renderChangeRequestMarkdown(cr, crTasks);
  writeShapingDoc(projectLocalPath, `docs/changes/CR-${cr.number}.md`, content);
}

function attachTasksToCr(
  db: DaedalusDb,
  cr: typeof changeRequests.$inferSelect,
): ChangeRequestWithTasks {
  const crTasks = db
    .select()
    .from(tasks)
    .where(eq(tasks.changeRequestId, cr.id))
    .all();
  return { ...cr, tasks: crTasks };
}

/**
 * Create a new change request (Chat or Change requests screen).
 * Numbers CRs per project inside the transaction and renders docs/changes/CR-<n>.md.
 */
export function createChangeRequest(
  db: DaedalusDb,
  projectId: number,
  input: CreateChangeRequestInput,
): ChangeRequestWithTasks {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  const title = validateSingleLineText(input.title, "title", 1, 200);
  const what = validateMultiLineText(input.what, "what", 1, 5000);
  const why = validateMultiLineText(input.why, "why", 0, 5000);
  const askedBy = validateSingleLineText(input.askedBy, "askedBy", 1, 200);
  const source = validateSource(input.source);
  const now = new Date().toISOString();

  const created = db.transaction((tx) => {
    const shaping = tx
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();
    const existing = tx
      .select({ number: changeRequests.number })
      .from(changeRequests)
      .where(eq(changeRequests.projectId, projectId))
      .all();
    let maxNum = 0;
    for (const row of existing) {
      if (row.number > maxNum) maxNum = row.number;
    }

    const [inserted] = tx
      .insert(changeRequests)
      .values({
        projectId,
        number: maxNum + 1,
        title: redact(title),
        what: redact(what),
        why: redact(why),
        askedBy: redact(askedBy),
        source,
        releaseVersion: shaping?.activeMilestoneVersion ?? null,
        status: "new",
        impactStatus: "none",
        createdAt: now,
      })
      .returning()
      .all();

    return inserted!;
  });

  writeChangeRequestFile(db, project.localPath, created);
  return { ...created, tasks: [] };
}

/**
 * Create a change request from an eligible open gate finding (UAT change-request or non-blocking finding).
 */
export function createChangeRequestFromFinding(
  db: DaedalusDb,
  projectId: number,
  findingId: number,
  input?: { askedBy?: string },
): {
  changeRequest: ChangeRequestWithTasks;
  finding: typeof gateFindings.$inferSelect;
} {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  const askedBy = input?.askedBy
    ? validateSingleLineText(input.askedBy, "askedBy", 1, 200)
    : "Owner";
  const now = new Date().toISOString();

  const result = db.transaction((tx) => {
    const finding = tx
      .select()
      .from(gateFindings)
      .where(and(eq(gateFindings.id, findingId), eq(gateFindings.projectId, projectId)))
      .get();

    if (!finding) {
      throw new ChangeRequestError(`Finding ${findingId} not found in project ${projectId}.`, 404);
    }

    const shaping = tx
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();

    if (!shaping?.activeMilestoneVersion || finding.releaseVersion !== shaping.activeMilestoneVersion) {
      throw new ChangeRequestError("Only findings of the active release can become change requests.", 409);
    }

    if (finding.state !== "open") {
      throw new ChangeRequestError("Only open findings can become change requests.", 409);
    }

    const isUatChangeFinding = finding.check === "uat" && finding.outcome === "change-request";
    if (!isUatChangeFinding && finding.blocking) {
      throw new ChangeRequestError(
        "Blocking non-UAT findings cannot become change requests.",
        400,
      );
    }

    if (isGateFindingConfirmedHighOrCritical(tx, finding)) {
      throw new ChangeRequestError(
        "Confirmed high or critical security findings require a fix task and cannot become change requests.",
        400,
      );
    }

    if (finding.needsManualRetest) {
      throw new ChangeRequestError(
        "Findings needing manual retest require a written reason via decideFinding and cannot become change requests.",
        400,
      );
    }

    const existingCr = tx
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.gateFindingId, finding.id))
      .get();
    if (existingCr) {
      throw new ChangeRequestError("This finding already has a change request.", 409);
    }

    if (!isUatChangeFinding && finding.outcome !== null && finding.outcome !== "change-request") {
      throw new ChangeRequestError("This finding already has another outcome.", 409);
    }

    const existing = tx
      .select({ number: changeRequests.number })
      .from(changeRequests)
      .where(eq(changeRequests.projectId, projectId))
      .all();
    let maxNum = 0;
    for (const row of existing) {
      if (row.number > maxNum) maxNum = row.number;
    }

    const rawTitle = finding.title.replace(/[\r\n]+/g, " ").trim();
    const title = rawTitle.length > 200 ? rawTitle.slice(0, 200) : rawTitle || `Finding #${finding.id}`;
    const rawWhat = (finding.detail ?? "").trim() || rawTitle || title;
    const what = rawWhat.length > 5000 ? rawWhat.slice(0, 5000) : rawWhat;
    const why = finding.location ? `From gate finding (${finding.check}) at ${finding.location}` : "";
    const source: ChangeRequestSource = finding.check === "uat" ? "uat" : "gate-finding";

    const [created] = tx
      .insert(changeRequests)
      .values({
        projectId,
        number: maxNum + 1,
        title: redact(title),
        what: redact(what),
        why: redact(why),
        askedBy: redact(askedBy),
        source,
        releaseVersion: finding.releaseVersion,
        gateFindingId: finding.id,
        status: "new",
        impactStatus: "none",
        createdAt: now,
      })
      .returning()
      .all();

    tx.update(gateFindings)
      .set({
        outcome: "change-request",
        decidedAt: finding.decidedAt ?? now,
      })
      .where(eq(gateFindings.id, finding.id))
      .run();

    const updatedFinding = tx
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, finding.id))
      .get()!;

    return { created: created!, finding: updatedFinding };
  });

  writeChangeRequestFile(db, project.localPath, result.created);
  return {
    changeRequest: { ...result.created, tasks: [] },
    finding: result.finding,
  };
}

// ---------------------------------------------------------------------------
// Impact parsing and read-only Claude analysis (ADR 0026)
// ---------------------------------------------------------------------------

const ALLOWED_IMPACT_KEYS = new Set([
  "specSections",
  "tasks",
  "mockScreens",
  "shippedVersions",
  "estimatedNewTasks",
  "summary",
]);

const ALLOWED_IMPACT_TASK_KEYS = new Set(["code", "status"]);

function validateStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  maxItemLen: number,
): string[] {
  if (!Array.isArray(raw)) {
    throw new ParseError(`Impact '${field}' must be an array`);
  }
  if (raw.length > maxItems) {
    throw new ParseError(`Impact '${field}' exceeds maximum length (${maxItems})`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== "string" || val.trim().length === 0 || val.length > maxItemLen) {
      throw new ParseError(
        `Impact '${field}[${i}]' must be a non-empty string <= ${maxItemLen} characters`,
      );
    }
    out.push(redact(val.trim()));
  }
  return out;
}

/**
 * Pure parser for the single fenced ```json block returned by Claude impact analysis.
 * Rejects missing/multiple blocks, unknown keys, oversized fields/arrays, and out-of-range counts.
 */
export function parseImpact(text: string): ChangeRequestImpact {
  if (typeof text !== "string") {
    throw new ParseError("Impact output must be a string");
  }

  const jsonBlocks = [...text.matchAll(/```json\s*\r?\n([\s\S]*?)\r?\n?```/gi)];
  if (jsonBlocks.length !== 1) {
    throw new ParseError(
      jsonBlocks.length === 0
        ? "No ```json block found in impact output"
        : `Expected exactly one \`\`\`json block in impact output, found ${jsonBlocks.length}`,
    );
  }

  const rawJson = jsonBlocks[0]![1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new ParseError(
      `Invalid JSON in impact output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ParseError("Impact output must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_IMPACT_KEYS.has(key)) {
      throw new ParseError(`Unknown key '${key}' in impact output`);
    }
  }
  for (const requiredKey of ALLOWED_IMPACT_KEYS) {
    if (!(requiredKey in obj)) {
      throw new ParseError(`Missing required key '${requiredKey}' in impact output`);
    }
  }

  const specSections = validateStringArray(obj.specSections, "specSections", 50, 200);
  const mockScreens = validateStringArray(obj.mockScreens, "mockScreens", 50, 200);
  const shippedVersions = validateStringArray(obj.shippedVersions, "shippedVersions", 50, 100);

  if (!Array.isArray(obj.tasks)) {
    throw new ParseError("Impact 'tasks' must be an array");
  }
  if (obj.tasks.length > 100) {
    throw new ParseError("Impact 'tasks' exceeds maximum length (100)");
  }
  const parsedTasks: Array<{ code: string; status: string }> = [];
  for (let i = 0; i < obj.tasks.length; i++) {
    const item = obj.tasks[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ParseError(`Impact 'tasks[${i}]' must be an object`);
    }
    const itemObj = item as Record<string, unknown>;
    for (const k of Object.keys(itemObj)) {
      if (!ALLOWED_IMPACT_TASK_KEYS.has(k)) {
        throw new ParseError(`Unknown key '${k}' in impact tasks[${i}]`);
      }
    }
    if (typeof itemObj.code !== "string" || itemObj.code.trim().length === 0 || itemObj.code.length > 40) {
      throw new ParseError(`Impact 'tasks[${i}].code' must be a non-empty string <= 40 characters`);
    }
    let status = "";
    if (itemObj.status !== undefined) {
      if (typeof itemObj.status !== "string" || itemObj.status.length > 40) {
        throw new ParseError(`Impact 'tasks[${i}].status' must be a string <= 40 characters`);
      }
      status = itemObj.status.trim();
    }
    parsedTasks.push({ code: itemObj.code.trim(), status });
  }

  if (
    typeof obj.estimatedNewTasks !== "number" ||
    !Number.isInteger(obj.estimatedNewTasks) ||
    obj.estimatedNewTasks < 0 ||
    obj.estimatedNewTasks > 200
  ) {
    throw new ParseError("Impact 'estimatedNewTasks' must be an integer between 0 and 200");
  }

  if (typeof obj.summary !== "string" || obj.summary.trim().length === 0 || obj.summary.length > 2000) {
    throw new ParseError("Impact 'summary' must be a non-empty string <= 2000 characters");
  }

  return {
    specSections,
    tasks: parsedTasks,
    mockScreens,
    shippedVersions,
    estimatedNewTasks: obj.estimatedNewTasks,
    summary: redact(obj.summary.trim()),
  };
}

export function buildImpactPrompt(
  project: typeof projects.$inferSelect,
  cr: typeof changeRequests.$inferSelect,
  projectTasks: Array<{ code: string; title: string; status: string }>,
): string {
  const taskList =
    projectTasks.length > 0
      ? projectTasks.map((t) => `- ${t.code} (${t.status}): ${t.title}`).join("\n")
      : "(none)";

  return [
    `[CR impact] Project: ${project.name} · Change request: CR-${cr.number}`,
    "",
    "You are running in a read-only worktree. Do not edit files or run commands.",
    "Inspect docs/SPEC.md, docs/PLAN.md, docs/mock.html, and the codebase to assess the impact of this change request.",
    "",
    `Title: ${cr.title}`,
    `Asked by: ${cr.askedBy}`,
    `What:\n${cr.what}`,
    cr.why ? `Why:\n${cr.why}` : "",
    "",
    "Known tasks in database:",
    taskList,
    "",
    "Reply with a brief explanation if helpful, and end with EXACTLY ONE ```json fenced block with these exact keys:",
    "```json",
    "{",
    '  "specSections": ["SPEC#Section"],',
    '  "tasks": [{"code": "T1.1", "status": "done"}],',
    '  "mockScreens": ["screen-name"],',
    '  "shippedVersions": ["v1.0"],',
    '  "estimatedNewTasks": 1,',
    '  "summary": "Short impact summary."',
    "}",
    "```",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Start a read-only Claude impact analysis in a detached worktree for CR-<n>.
 * Returns immediately (HTTP 202) with { changeRequestId, number, promise }.
 */
export async function startImpactRun(
  deps: ChangeRequestDeps,
  projectId: number,
  number: number,
): Promise<{ changeRequestId: number; number: number; promise: Promise<void> }> {
  const { db } = deps;

  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  const cr = db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, projectId), eq(changeRequests.number, number)))
    .get();
  if (!cr) {
    throw new ChangeRequestError(`CR-${number} not found in project ${projectId}.`, 404);
  }

  const claudeProv = db
    .select()
    .from(providersTable)
    .where(eq(providersTable.name, "claude"))
    .get();
  if (!claudeProv) {
    throw new ChangeRequestError("Provider 'claude' not found in database.", 409);
  }

  const shaping = db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const gitRef = shaping?.activeMilestoneBranch || project.defaultBranch || "main";
  const runExecGit = deps.gitOps?.execGit ?? execGit;

  let headSha: string;
  try {
    const revRes = await runExecGit(
      ["rev-parse", "--verify", "--end-of-options", `${gitRef}^{commit}`],
      { cwd: project.localPath },
    );
    headSha = revRes.stdout.trim();
    if (!headSha) throw new Error("Empty head SHA");
  } catch (err) {
    throw new ChangeRequestError(
      `Cannot resolve commit for ${gitRef}: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  try {
    db.transaction((tx) => {
      const running = tx
        .select()
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.projectId, projectId),
            eq(changeRequests.impactStatus, "running"),
          ),
        )
        .get();
      if (running) {
        throw new ChangeRequestError(
          `Impact analysis is already running for CR-${running.number}.`,
          409,
        );
      }

      tx.update(changeRequests)
        .set({
          impactStatus: "running",
          impactError: null,
        })
        .where(eq(changeRequests.id, cr.id))
        .run();
    });
  } catch (err: unknown) {
    if (err instanceof ChangeRequestError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new ChangeRequestError("An impact analysis is already running for this project.", 409);
    }
    throw err;
  }

  const worktreeDir = resolve(
    deps.dataDir,
    "worktrees",
    `cr-impact-${project.id}-${cr.id}`,
  );

  let session: ImpactSession | null = null;
  const runEntry: ActiveImpactRun = {
    crId: cr.id,
    projectId: project.id,
    worktreeDir,
    repoDir: project.localPath,
    stopRequested: false,
    promise: Promise.resolve(),
    getSession: () => session,
  };
  activeImpactRuns.set(cr.id, runEntry);

  const backgroundPromise = (async () => {
    let impactStatus: "done" | "error" = "done";
    let impactError: string | null = null;
    let resolvedImpact: ChangeRequestImpact | null = null;
    let timer: NodeJS.Timeout | undefined;

    try {
      mkdirSync(dirname(worktreeDir), { recursive: true });
      const addDetached = deps.gitOps?.addDetachedWorktree ?? defaultAddDetachedWorktree;
      await addDetached(project.localPath, worktreeDir, headSha);
      if (runEntry.stopRequested) {
        impactStatus = "error";
        impactError = "server stopped";
        return;
      }

      session = await deps.sessions.start(
        { ...project, localPath: worktreeDir },
        "claude",
        { permissionPolicy: "read-only" },
      );
      if (runEntry.stopRequested) {
        await session.cancel?.().catch(() => undefined);
        await session.stop().catch(() => undefined);
        session = null;
        impactStatus = "error";
        impactError = "server stopped";
        return;
      }

      const projectTasks = db
        .select({
          code: tasks.code,
          title: tasks.title,
          status: tasks.status,
        })
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .all();

      const prompt = buildImpactPrompt(project, cr, projectTasks);
      let messageText = "";
      const off = session.onEvent?.((e: AgentEvent) => {
        if (e.type === "message") {
          messageText += e.text;
        }
      });

      const timeoutMs = deps.impactTimeoutMs ?? 10 * 60 * 1000;
      const timeoutPromise = new Promise<"timed-out">((res) => {
        timer = setTimeout(() => res("timed-out"), timeoutMs);
      });

      const raceResult = await Promise.race([session.prompt(prompt), timeoutPromise]);
      clearTimeout(timer);
      timer = undefined;
      off?.();

      if (runEntry.stopRequested) {
        await session.cancel?.().catch(() => undefined);
        await session.stop().catch(() => undefined);
        session = null;
        impactStatus = "error";
        impactError = "server stopped";
        return;
      }

      if (raceResult === "timed-out") {
        await session.cancel?.().catch(() => undefined);
        await session.stop().catch(() => undefined);
        session = null;
        impactStatus = "error";
        impactError = "Impact analysis timed out.";
        return;
      }

      await session.stop().catch(() => undefined);
      session = null;

      if (runEntry.stopRequested) {
        impactStatus = "error";
        impactError = "server stopped";
        return;
      }

      const parsed = parseImpact(messageText);

      // Re-read task statuses from the database; never trust model-supplied statuses
      const dbTasks = db
        .select({ code: tasks.code, status: tasks.status })
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .all();
      const byCode = new Map<string, { code: string; status: string }>();
      for (const t of dbTasks) {
        byCode.set(t.code.toLowerCase(), { code: t.code, status: t.status });
      }

      const verifiedTasks: Array<{ code: string; status: string }> = [];
      const seenCodes = new Set<string>();
      for (const item of parsed.tasks) {
        const match = byCode.get(item.code.toLowerCase());
        if (match && !seenCodes.has(match.code.toLowerCase())) {
          seenCodes.add(match.code.toLowerCase());
          verifiedTasks.push(match);
        }
      }

      resolvedImpact = {
        ...parsed,
        tasks: verifiedTasks,
      };
    } catch (err: unknown) {
      if (runEntry.stopRequested) {
        impactStatus = "error";
        impactError = "server stopped";
      } else {
        impactStatus = "error";
        impactError = redact(err instanceof Error ? err.message : String(err)).slice(0, 2000);
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }

      if (runEntry.stopRequested) {
        impactStatus = "error";
        impactError = "server stopped";
        resolvedImpact = null;
      }

      if (session) {
        await session.cancel?.().catch(() => undefined);
        await session.stop().catch(() => undefined);
        session = null;
      }

      if (existsSync(worktreeDir)) {
        const remove = deps.gitOps?.removeWorktree ?? defaultRemoveWorktree;
        try {
          await remove(project.localPath, worktreeDir);
        } catch {
          // ignore
        }
        try {
          rmSync(worktreeDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }

      activeImpactRuns.delete(cr.id);

      try {
        db.update(changeRequests)
          .set(
            impactStatus === "done" && resolvedImpact
              ? {
                  impactStatus: "done",
                  impact: resolvedImpact,
                  impactError: null,
                }
              : {
                  impactStatus: "error",
                  impactError: impactError ?? "Impact analysis failed.",
                },
          )
          .where(eq(changeRequests.id, cr.id))
          .run();

        const updated = db
          .select()
          .from(changeRequests)
          .where(eq(changeRequests.id, cr.id))
          .get();
        if (updated) {
          writeChangeRequestFile(db, project.localPath, updated);
        }
      } catch {
        // ignore
      }
    }
  })();

  runEntry.promise = backgroundPromise;

  return { changeRequestId: cr.id, number: cr.number, promise: backgroundPromise };
}

/** Stop all active CR impact runs and remove their worktrees (server shutdown). */
export async function stopAllImpactRuns(db: DaedalusDb): Promise<void> {
  const runs = [...activeImpactRuns.values()];
  for (const active of runs) {
    active.stopRequested = true;
  }

  for (const active of runs) {
    const s = active.getSession();
    if (s) {
      try {
        await s.cancel?.();
      } catch {
        // ignore
      }
      try {
        await s.stop();
      } catch {
        // ignore
      }
    }
  }

  await Promise.allSettled(runs.map((active) => active.promise));
  for (const active of runs) {
    activeImpactRuns.delete(active.crId);
  }

  try {
    db.update(changeRequests)
      .set({
        impactStatus: "error",
        impactError: "server stopped",
      })
      .where(eq(changeRequests.impactStatus, "running"))
      .run();
  } catch {
    // ignore
  }
}

/** Mark any left-over running CR impact runs as error on server startup. */
export function recoverImpactRunsOnStartup(db: DaedalusDb): void {
  try {
    db.update(changeRequests)
      .set({
        impactStatus: "error",
        impactError: "server restarted",
      })
      .where(eq(changeRequests.impactStatus, "running"))
      .run();
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Decisions & CR Tasks (ADR 0026)
// ---------------------------------------------------------------------------

/**
 * Validate `clientApprovedOn` as an exact `YYYY-MM-DD` real calendar date not later than today (UTC).
 */
function validateClientApprovedOn(raw: unknown): string {
  const rawDate = validateSingleLineText(raw, "clientApprovedOn", 1, 40);
  const match = DATE_RE.exec(rawDate);
  if (!match) {
    throw new ChangeRequestError("clientApprovedOn must be a valid date (YYYY-MM-DD).", 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new ChangeRequestError("clientApprovedOn must be a valid calendar date (YYYY-MM-DD).", 400);
  }
  const today = new Date().toISOString().slice(0, 10);
  if (rawDate > today) {
    throw new ChangeRequestError("clientApprovedOn cannot be later than today.", 400);
  }
  return rawDate;
}

/**
 * Decide a change request once: next | reject | into-current.
 * Resolves any linked gate finding and re-renders docs/changes/CR-<n>.md.
 */
export function decideChangeRequest(
  db: DaedalusDb,
  projectId: number,
  number: number,
  input: DecideChangeRequestInput,
): ChangeRequestWithTasks {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  const decision = input.decision;
  if (decision !== "next" && decision !== "reject" && decision !== "into-current") {
    throw new ChangeRequestError("decision must be 'next', 'reject', or 'into-current'.", 400);
  }

  let reason: string | null = null;
  if (decision === "reject") {
    const trimmedReason = validateMultiLineText(input.reason, "reason", 10, 2000);
    reason = redact(trimmedReason);
  } else if (input.reason !== undefined && input.reason !== null && input.reason.trim() !== "") {
    reason = redact(validateMultiLineText(input.reason, "reason", 0, 2000));
  }

  let clientApprovedBy: string | null = null;
  let clientApprovedAt: string | null = null;
  if (project.profile === "client" && (decision === "next" || decision === "into-current")) {
    clientApprovedBy = redact(
      validateSingleLineText(input.clientApprovedBy, "clientApprovedBy", 1, 200),
    );
    clientApprovedAt = validateClientApprovedOn(input.clientApprovedOn);
  }

  if (decision === "into-current") {
    refreshVerifyStage(db, projectId);
  }

  const now = new Date().toISOString();

  const updated = db.transaction((tx) => {
    const cr = tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, projectId), eq(changeRequests.number, number)))
      .get();

    if (!cr) {
      throw new ChangeRequestError(`CR-${number} not found in project ${projectId}.`, 404);
    }

    if (cr.status !== "new" || cr.decision !== null) {
      throw new ChangeRequestError("Change request has already been decided.", 409);
    }

    let linkedFindingProtected: { fixTaskId: number | null; decidedAt: string | null } | null = null;
    if (cr.gateFindingId !== null) {
      const linkedFinding = tx
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.id, cr.gateFindingId))
        .get();
      if (linkedFinding) {
        const isConfirmedHighOrCritical = isGateFindingConfirmedHighOrCritical(tx, linkedFinding);
        const isManualRetest = Boolean(linkedFinding.needsManualRetest);
        if (isConfirmedHighOrCritical || isManualRetest) {
          linkedFindingProtected = {
            fixTaskId: linkedFinding.fixTaskId,
            decidedAt: linkedFinding.decidedAt,
          };
          if (decision !== "reject") {
            throw new ChangeRequestError(
              isManualRetest
                ? "The linked finding needs manual retest; reject this change request and then accept or defer the finding with a written reason."
                : "The linked finding is now a confirmed high or critical security finding; withdraw this change request (reject it) and make a fix task.",
              409,
            );
          }
        }
      }
    }

    if (decision === "into-current") {
      const shaping = tx
        .select()
        .from(shapingState)
        .where(eq(shapingState.projectId, projectId))
        .get();

      if (!shaping?.activeMilestoneVersion || !shaping.activeMilestoneFrozen) {
        throw new ChangeRequestError("No active milestone for into-current.", 409);
      }
      if (shaping.activeMilestoneVerifyStartedAt) {
        throw new ChangeRequestError(
          "Cannot accept into current milestone once Verify has started.",
          409,
        );
      }
      if (cr.releaseVersion !== shaping.activeMilestoneVersion) {
        throw new ChangeRequestError(
          "Cannot accept into current milestone: CR was captured against another release.",
          409,
        );
      }
    }

    const nextStatus: ChangeRequestStatus =
      decision === "next"
        ? "next"
        : decision === "reject"
          ? "rejected"
          : "accepted-current";

    tx.update(changeRequests)
      .set({
        status: nextStatus,
        decision,
        reason,
        decidedAt: now,
        clientApprovedBy,
        clientApprovedAt,
      })
      .where(eq(changeRequests.id, cr.id))
      .run();

    if (cr.gateFindingId !== null) {
      if (linkedFindingProtected && decision === "reject") {
        const existingFixTask =
          linkedFindingProtected.fixTaskId !== null
            ? tx
                .select({ status: tasks.status })
                .from(tasks)
                .where(eq(tasks.id, linkedFindingProtected.fixTaskId))
                .get()
            : undefined;
        const hasUnfinishedFixTask = !isFixTaskFinishedOrMissing(
          linkedFindingProtected.fixTaskId,
          existingFixTask,
        );

        tx.update(gateFindings)
          .set(
            hasUnfinishedFixTask
              ? {
                  state: "open",
                  outcome: "fix-task",
                  reason: null,
                  decidedAt: linkedFindingProtected.decidedAt ?? now,
                }
              : {
                  state: "open",
                  outcome: null,
                  reason: null,
                  decidedAt: null,
                },
          )
          .where(eq(gateFindings.id, cr.gateFindingId))
          .run();
      } else {
        tx.update(gateFindings)
          .set({
            state: "resolved",
            outcome: "change-request",
            decidedAt: now,
          })
          .where(eq(gateFindings.id, cr.gateFindingId))
          .run();
      }
    }

    return tx
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, cr.id))
      .get()!;
  });

  writeChangeRequestFile(db, project.localPath, updated);
  return attachTasksToCr(db, updated);
}

/**
 * Add a frozen queued task CR<n>-<k> for an accepted-current CR before Verify starts.
 */
export function addChangeRequestTask(
  db: DaedalusDb,
  projectId: number,
  number: number,
  input: AddChangeRequestTaskInput,
): { task: typeof tasks.$inferSelect; changeRequest: ChangeRequestWithTasks } {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  const title = validateSingleLineText(input.title, "title", 1, 200);
  const description = validateMultiLineText(input.description, "description", 1, 5000);
  const checkCommand = validateSingleLineText(input.checkCommand, "checkCommand", 1, 500);

  refreshVerifyStage(db, projectId);
  const now = new Date().toISOString();

  const result = db.transaction((tx) => {
    const cr = tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, projectId), eq(changeRequests.number, number)))
      .get();

    if (!cr) {
      throw new ChangeRequestError(`CR-${number} not found in project ${projectId}.`, 404);
    }

    if (cr.status !== "accepted-current") {
      throw new ChangeRequestError(
        "Tasks can only be added to an accepted-current change request.",
        409,
      );
    }

    const shaping = tx
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectId))
      .get();

    if (!shaping?.activeMilestoneVersion || !shaping.activeMilestoneFrozen) {
      throw new ChangeRequestError("No active milestone.", 409);
    }
    if (shaping.activeMilestoneVerifyStartedAt) {
      throw new ChangeRequestError(
        "Cannot add CR tasks once Verify has started.",
        409,
      );
    }
    if (cr.releaseVersion !== shaping.activeMilestoneVersion) {
      throw new ChangeRequestError(
        "Change request does not belong to the active release.",
        409,
      );
    }

    const existingTasks = tx
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .all();

    const prefixRe = new RegExp(`^CR${cr.number}-(\\d+)$`, "i");
    const usedNums = new Set<number>();
    for (const t of existingTasks) {
      const m = prefixRe.exec(t.code);
      if (m && m[1]) {
        usedNums.add(parseInt(m[1], 10));
      }
    }

    let nextK = 1;
    while (usedNums.has(nextK)) {
      nextK++;
    }
    const taskCode = `CR${cr.number}-${nextK}`;
    const activeMilestone = shaping.activeMilestoneCode ?? shaping.activeMilestoneVersion;

    const [newTask] = tx
      .insert(tasks)
      .values({
        projectId,
        code: taskCode,
        title: redact(title),
        tag: "claude",
        description: redact(description),
        checkCommand,
        milestoneCode: activeMilestone,
        status: "queued",
        frozenAt: now,
        changeRequestId: cr.id,
        createdAt: now,
      })
      .returning()
      .all();

    return { task: newTask!, cr };
  });

  writeChangeRequestFile(db, project.localPath, result.cr);
  return {
    task: result.task,
    changeRequest: attachTasksToCr(db, result.cr),
  };
}

/**
 * Promote accepted-current CRs to `applied` when they have >= 1 task and all are `done`.
 */
export function refreshChangeRequestStatus(db: DaedalusDb, projectId: number): void {
  const acceptedCrs = db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, "accepted-current"),
      ),
    )
    .all();

  if (acceptedCrs.length === 0) return;

  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();

  for (const cr of acceptedCrs) {
    const crTasks = db
      .select()
      .from(tasks)
      .where(eq(tasks.changeRequestId, cr.id))
      .all();
    if (crTasks.length >= 1 && crTasks.every((t) => t.status === "done")) {
      db.update(changeRequests)
        .set({ status: "applied" })
        .where(eq(changeRequests.id, cr.id))
        .run();
      if (project) {
        const updated = db
          .select()
          .from(changeRequests)
          .where(eq(changeRequests.id, cr.id))
          .get();
        if (updated) {
          writeChangeRequestFile(db, project.localPath, updated);
        }
      }
    }
  }
}

export function listChangeRequests(
  db: DaedalusDb,
  projectId: number,
): ChangeRequestWithTasks[] {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  refreshChangeRequestStatus(db, projectId);

  const rows = db
    .select()
    .from(changeRequests)
    .where(eq(changeRequests.projectId, projectId))
    .orderBy(desc(changeRequests.number))
    .all();

  return rows.map((cr) => attachTasksToCr(db, cr));
}

export function getChangeRequest(
  db: DaedalusDb,
  projectId: number,
  number: number,
): ChangeRequestWithTasks {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new ChangeRequestError(`Project ${projectId} not found.`, 404);
  }

  refreshChangeRequestStatus(db, projectId);

  const cr = db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, projectId), eq(changeRequests.number, number)))
    .get();
  if (!cr) {
    throw new ChangeRequestError(`CR-${number} not found in project ${projectId}.`, 404);
  }

  return attachTasksToCr(db, cr);
}

/**
 * Release gate line for change requests (ADR 0026):
 * fail while any CR aimed at the active release is `new` or `accepted-current`; else pass.
 */
export function getChangeRequestGateLine(
  db: DaedalusDb,
  projectId: number,
): GateCheckResult {
  refreshChangeRequestStatus(db, projectId);

  const shaping = db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const releaseVersion = shaping?.activeMilestoneVersion ?? null;
  if (!releaseVersion) {
    return { status: "fail", detail: "No active release milestone" };
  }

  const openCrs = db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.releaseVersion, releaseVersion),
        inArray(changeRequests.status, ["new", "accepted-current"]),
      ),
    )
    .orderBy(changeRequests.number)
    .all();

  if (openCrs.length > 0) {
    const names = openCrs.map((c) => `CR-${c.number}`).join(", ");
    return {
      status: "fail",
      detail: `Open change request(s): ${names}`,
    };
  }

  return {
    status: "pass",
    detail: "No open change requests for this release",
  };
}
