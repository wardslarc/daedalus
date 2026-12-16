/**
 * Security test planner + specialist workers orchestrator (T6.9b, ADR 0028, ADR 0013).
 * Starts the throwaway runtime (instance + scoped proxy + MCP tools), runs a Claude
 * planner to build an area checklist, then runs one worker per area under the
 * `tools-only` permission policy with Daedalus's MCP server as its only MCP entry.
 */
import { and, desc, eq } from "drizzle-orm";
import { effectiveGeminiAllowed, rulesFor } from "@daedalus/core/profiles";
import type {
  DaedalusDb,
  SectestArea,
  SectestBudgets,
  SectestChecklistItem,
} from "@daedalus/db";
import {
  SECTEST_AREAS,
  projects,
  sectestExchanges,
  sectestFindings,
  sectestRuns,
  shapingState,
  uatAppConfig,
} from "@daedalus/db";
import {
  redact,
  type AgentSession,
  type SessionManager,
  type SessionMcpServer,
  type SessionProject,
} from "@daedalus/providers";
import {
  DEFAULT_SECTEST_BUDGETS,
  MAX_SECTEST_BUDGETS,
  SectestError,
  completeSecurityTestRun,
  getActiveSectestRun,
  startSecurityTestRuntime,
  syncSectestFindingsToGate,
  type SectestDeps,
} from "./runs.js";
export { syncSectestFindingsToGate };
import { discoverRoutes } from "./tools-server.js";
import { readShapingDoc, SHAPING_DOCS } from "../shaping.js";

const DEFAULT_PROMPT_TIMEOUT_MS = 600_000;
const SECTEST_MCP_TOOLS = [
  "http_request",
  "get_exchange",
  "list_routes",
  "record_finding",
] as const;

export type SectestProviderPlan = {
  planner: string;
  workers: string[];
  all: string[];
};

export function pickSectestProviders(
  project: { profile: string; geminiAllowed: boolean },
  availableProviderIds: readonly string[],
): SectestProviderPlan {
  // Enforce profile rules (throws ProfileRuleError on unknown profile).
  rulesFor(project.profile);

  const hasClaude = availableProviderIds.includes("claude");
  const hasAntigravity = availableProviderIds.includes("antigravity");

  if (!hasClaude) {
    throw new SectestError("Claude provider is required for security testing.", 409);
  }

  // Work profile strictly uses Claude only (ADR 0013 / ADR 0028).
  if (project.profile === "work") {
    return {
      planner: "claude",
      workers: ["claude"],
      all: ["claude"],
    };
  }

  const workers =
    effectiveGeminiAllowed({ name: "", ...project }) && hasAntigravity
      ? ["claude", "antigravity"]
      : ["claude"];

  return {
    planner: "claude",
    workers,
    all: workers,
  };
}

/**
 * Pick the provider for retesting a reproduced finding (T6.9c, ADR 0028).
 * Uses the other provider (claude <-> antigravity) when Gemini is allowed and
 * available; Work profile strictly uses a second claude session.
 */
export function pickRetestProvider(
  project: { profile: string; geminiAllowed: boolean },
  availableProviderIds: readonly string[],
  foundByProvider: string,
): string {
  rulesFor(project.profile);
  const hasClaude = availableProviderIds.includes("claude");
  if (!hasClaude) {
    throw new SectestError("Claude provider is required for security testing.", 409);
  }
  if (project.profile === "work") {
    return "claude";
  }
  const hasAntigravity = availableProviderIds.includes("antigravity");
  if (effectiveGeminiAllowed({ name: "", ...project }) && hasAntigravity) {
    return foundByProvider === "claude" ? "antigravity" : "claude";
  }
  return "claude";
}

export type SecurityTestPreview = {
  defaultBudgets: SectestBudgets;
  maxBudgets: SectestBudgets;
  providers: SectestProviderPlan | null;
  areas: readonly SectestArea[];
  canStart: boolean;
  blockedReason: string | null;
};

export type SecurityTestState = {
  preview: SecurityTestPreview;
  latestRun: typeof sectestRuns.$inferSelect | null;
  findings: (typeof sectestFindings.$inferSelect)[];
  exchangeCount: number;
};

export type SectestOrchestratorDeps = SectestDeps & {
  sessions: SessionManager;
  availableProviders?: readonly string[];
  areas?: readonly SectestArea[];
  promptTimeoutMs?: number;
  syncFindings?: (db: DaedalusDb, runId: number) => void;
  onSessionStarted?: (info: {
    role: "planner" | "worker" | "retest";
    area?: SectestArea;
    providerId: string;
    session: AgentSession;
  }) => void;
};

export function getSecurityTestState(
  deps: Pick<SectestOrchestratorDeps, "db" | "availableProviders">,
  projectId: number,
): SecurityTestState {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new SectestError(`Project ${projectId} not found.`, 404);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const appConfig = deps.db
    .select()
    .from(uatAppConfig)
    .where(eq(uatAppConfig.projectId, projectId))
    .get();

  const available = deps.availableProviders ?? ["claude"];
  let providers: SectestProviderPlan | null = null;
  let blockedReason: string | null = null;

  try {
    providers = pickSectestProviders(project, available);
  } catch (err) {
    blockedReason = err instanceof Error ? err.message : String(err);
  }

  if (
    !blockedReason &&
    (!shaping?.activeMilestoneFrozen ||
      !shaping.activeMilestoneVersion ||
      !shaping.activeMilestoneBranch)
  ) {
    blockedReason = "An active frozen release is required to start a security test.";
  } else if (!blockedReason && !appConfig) {
    blockedReason = "Configure the UAT app start command before running a security test.";
  }

  const latestRun =
    deps.db
      .select()
      .from(sectestRuns)
      .where(eq(sectestRuns.projectId, projectId))
      .orderBy(desc(sectestRuns.id))
      .limit(1)
      .get() ?? null;

  if (
    !blockedReason &&
    (getActiveSectestRun(projectId) ||
      latestRun?.status === "starting" ||
      latestRun?.status === "running")
  ) {
    blockedReason = "A security test run is already active for this project.";
  }

  const findings = latestRun
    ? deps.db
        .select()
        .from(sectestFindings)
        .where(eq(sectestFindings.runId, latestRun.id))
        .orderBy(desc(sectestFindings.id))
        .all()
    : [];

  const exchangeCount = latestRun
    ? deps.db
        .select()
        .from(sectestExchanges)
        .where(eq(sectestExchanges.runId, latestRun.id))
        .all().length
    : 0;

  return {
    preview: {
      defaultBudgets: DEFAULT_SECTEST_BUDGETS,
      maxBudgets: MAX_SECTEST_BUDGETS,
      providers,
      areas: SECTEST_AREAS,
      canStart: blockedReason === null,
      blockedReason,
    },
    latestRun,
    findings,
    exchangeCount,
  };
}

function defaultChecklistFor(areas: readonly SectestArea[]): SectestChecklistItem[] {
  const defaults: Record<SectestArea, string[]> = {
    "auth-sessions": ["Verify unauthenticated access to protected routes is refused", "Check session cookie flags and invalid-session handling"],
    "csrf-origin-ws": ["Verify state-changing POST routes reject missing CSRF headers or foreign Origin"],
    "injection-traversal": ["Probe query/body/path parameters for SQL injection and path traversal"],
    "secrets-exposure": ["Check error responses, static routes, and API payloads for leaked secrets or stack traces"],
    dependencies: ["Inspect package manifests and exposed endpoints for known vulnerable components"],
    "profile-bypass": ["Verify profile restrictions cannot be bypassed through direct API calls"],
  };
  return areas.map((area) => ({ area, items: defaults[area] }));
}

export function parsePlannerChecklist(
  text: string,
  allowedAreas: readonly SectestArea[],
): SectestChecklistItem[] {
  const allowedSet = new Set<string>(allowedAreas);
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenceMatch ? fenceMatch[1]! : text;

  try {
    const parsed = JSON.parse(candidate.trim()) as unknown;
    const rawList =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { checklist?: unknown }).checklist)
        ? (parsed as { checklist: unknown[] }).checklist
        : Array.isArray(parsed)
          ? parsed
          : null;

    if (!rawList) return defaultChecklistFor(allowedAreas);

    const byArea = new Map<SectestArea, string[]>();
    for (const entry of rawList) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const area = (entry as { area?: unknown }).area;
      const items = (entry as { items?: unknown }).items;
      if (typeof area !== "string" || !allowedSet.has(area)) continue;
      if (!Array.isArray(items)) continue;
      const cleanItems = items
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 300))
        .slice(0, 10);
      if (cleanItems.length > 0) {
        byArea.set(area as SectestArea, cleanItems);
      }
    }

    if (byArea.size === 0) return defaultChecklistFor(allowedAreas);
    return allowedAreas
      .filter((a) => byArea.has(a))
      .map((a) => ({ area: a, items: byArea.get(a)! }));
  } catch {
    return defaultChecklistFor(allowedAreas);
  }
}

export function buildPlannerPrompt(worktreeDir: string, areas: readonly SectestArea[]): string {
  let specSnippet = "(No docs/SPEC.md found)";
  try {
    const specDoc = readShapingDoc(worktreeDir, SHAPING_DOCS.spec);
    if (specDoc.exists && specDoc.content !== null) {
      specSnippet = redact(specDoc.content).slice(0, 8000);
    }
  } catch {
    // Refused (e.g. symlink, hardlink, non-regular file, or path escape): treat as missing.
  }
  const routes = discoverRoutes(worktreeDir).slice(0, 80);
  const routeLines =
    routes.length > 0
      ? routes.map((r) => `- ${r.method} ${r.path} (${r.file})`).join("\n")
      : "(No static routes discovered; call list_routes if needed)";

  return [
    "[Sectest planner]",
    "You are planning a localhost-only security test against a throwaway instance of this app.",
    "You have read-only access to the worktree and Daedalus's MCP tools (list_routes, http_request, get_exchange).",
    "Do NOT attempt shell commands, file writes, or external network requests.",
    "",
    `Target areas: ${areas.join(", ")}`,
    "",
    "Discovered routes:",
    routeLines,
    "",
    "Spec excerpt:",
    specSnippet,
    "",
    "Return a JSON block with a checklist of specific checks per area:",
    '```json',
    '{"checklist":[{"area":"auth-sessions","items":["..."]}]}',
    '```',
  ].join("\n");
}

function buildWorkerPrompt(area: SectestArea, items: readonly string[]): string {
  return [
    `[Sectest worker:${area}]`,
    `You are a specialist security worker for area "${area}" testing a throwaway localhost instance.`,
    "Use ONLY Daedalus's MCP tools: list_routes, http_request, get_exchange, and record_finding.",
    "Do NOT use shell, file writes, or external network fetches (they are denied).",
    "A finding is stored ONLY if you call record_finding with exchangeIds from this run and a matcher on the last response that reproduces against a fresh instance.",
    "",
    "Checklist items to probe:",
    ...items.map((item, i) => `${i + 1}. ${item}`),
  ].join("\n");
}

function buildRetestPrompt(finding: typeof sectestFindings.$inferSelect): string {
  return [
    "[Sectest retest]",
    `Finding #${finding.id} (${finding.severity}, area: ${finding.area}, found by: ${finding.foundByProvider})`,
    `Title: ${finding.title}`,
    `Detail: ${finding.detail}`,
    `Proof: ${JSON.stringify(finding.proof)}`,
    "",
    "Retest this finding against the throwaway localhost instance using ONLY Daedalus's MCP tools (http_request, get_exchange, list_routes).",
    "Do NOT use shell, file writes, or external network fetches (they are denied).",
    "Return a JSON block indicating whether you independently confirm the vulnerability:",
    "```json",
    '{"confirmed": true, "notes": "..."}',
    "```",
  ].join("\n");
}

export function parseRetestDecision(text: string): { confirmed: boolean; notes?: string } {
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenceMatch ? fenceMatch[1]! : text).trim();
  if (!candidate) {
    return { confirmed: false };
  }
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as { confirmed?: unknown; notes?: unknown };
      const confirmed = obj.confirmed === true;
      const notes =
        typeof obj.notes === "string" && obj.notes.trim().length > 0
          ? redact(obj.notes.trim()).slice(0, 1000)
          : undefined;
      return { confirmed, ...(notes ? { notes } : {}) };
    }
  } catch {
    // Fall through to plausible when reply is not valid JSON.
  }
  return { confirmed: false };
}

export type SecurityTestRunResult = {
  run: typeof sectestRuns.$inferSelect;
  findings: (typeof sectestFindings.$inferSelect)[];
};

export type StartedSecurityTest = {
  run: typeof sectestRuns.$inferSelect;
  done: Promise<SecurityTestRunResult>;
};

export async function startSecurityTest(
  deps: SectestOrchestratorDeps,
  projectId: number,
  budgetsInput?: Partial<SectestBudgets>,
): Promise<StartedSecurityTest> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new SectestError(`Project ${projectId} not found.`, 404);
  }

  const available = deps.availableProviders ?? ["claude"];
  const providerPlan = pickSectestProviders(project, available);
  const targetAreas = deps.areas && deps.areas.length > 0 ? deps.areas : SECTEST_AREAS;
  const promptTimeoutMs = deps.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;

  const runtime = await startSecurityTestRuntime(deps, projectId, budgetsInput);
  const runId = runtime.run.id;

  const updatedRun = deps.db
    .update(sectestRuns)
    .set({ providers: providerPlan.all })
    .where(eq(sectestRuns.id, runId))
    .returning()
    .get();

  const mcpServer: SessionMcpServer = {
    name: "daedalus-sectest",
    command: process.execPath,
    args: [runtime.toolsEntryPath, "--run", String(runId)],
    env: [
      { name: "DAE_SECTEST_CONTROL_PORT", value: String(runtime.controlPort) },
      { name: "DAE_SECTEST_TOKEN", value: runtime.token },
    ],
  };

  const sessionProject: SessionProject = {
    id: project.id,
    name: project.name,
    localPath: runtime.worktreeDir,
    profile: project.profile,
    geminiAllowed: project.geminiAllowed,
  };

  const isRunStillActive = (): boolean => {
    const active = getActiveSectestRun(projectId);
    return Boolean(active && active.runId === runId && !active.cancelled && !active.finishing);
  };
  const runDeadlineMs = Date.now() + Math.max(1, Math.ceil(updatedRun.budgets.maxSeconds * 1000));

  const runAgentTurn = async (
    providerId: string,
    promptText: string,
    role: "planner" | "worker" | "retest",
    area?: SectestArea,
  ): Promise<string> => {
    if (!isRunStillActive()) return "";
    runtime.controlServer.setRunProvider(runId, providerId);

    const session = await deps.sessions.start(sessionProject, providerId, {
      permissionPolicy: "tools-only",
      mcpServers: [mcpServer],
      allowedMcpTools: SECTEST_MCP_TOOLS,
    });

    if (!isRunStillActive()) {
      await session.stop().catch(() => undefined);
      return "";
    }

    const active = getActiveSectestRun(projectId);
    if (active && active.runId === runId) {
      active.activeSession = session;
    }
    deps.onSessionStarted?.({ role, ...(area ? { area } : {}), providerId, session });

    const chunks: string[] = [];
    const off = session.onEvent((ev) => {
      if (ev.type === "message") chunks.push(ev.text);
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const remainingBudgetMs = Math.max(1, runDeadlineMs - Date.now());
      const effectiveTimeoutMs = Math.min(promptTimeoutMs, remainingBudgetMs);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Security test ${role} timed out after ${effectiveTimeoutMs}ms`));
        }, effectiveTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([session.prompt(promptText), timeoutPromise]);
      return chunks.join("");
    } finally {
      if (timer) clearTimeout(timer);
      off();
      const currentActive = getActiveSectestRun(projectId);
      if (currentActive && currentActive.runId === runId && currentActive.activeSession === session) {
        currentActive.activeSession = null;
      }
      try {
        await session.stop();
      } catch {
        // ignore
      }
    }
  };

  const done = (async (): Promise<SecurityTestRunResult> => {
    let runError: string | undefined;
    let partialError: string | undefined;
    try {
      // Phase 1: Planner (Claude) — failure falls back to default checklist
      let plannerReply = "";
      try {
        plannerReply = await runAgentTurn(
          providerPlan.planner,
          buildPlannerPrompt(runtime.worktreeDir, targetAreas),
          "planner",
        );
      } catch {
        plannerReply = "";
      }

      if (isRunStillActive()) {
        const checklist = parsePlannerChecklist(plannerReply, targetAreas);
        deps.db
          .update(sectestRuns)
          .set({ plannerChecklist: checklist })
          .where(eq(sectestRuns.id, runId))
          .run();

        // Phase 2: Workers (one per area)
        const failedWorkers: Array<{ area: SectestArea; reason: string }> = [];
        let attemptedWorkers = 0;

        for (let i = 0; i < checklist.length; i += 1) {
          if (!isRunStillActive()) break;
          const entry = checklist[i]!;
          const workerProvider = providerPlan.workers[i % providerPlan.workers.length]!;
          attemptedWorkers += 1;
          try {
            await runAgentTurn(
              workerProvider,
              buildWorkerPrompt(entry.area, entry.items),
              "worker",
              entry.area,
            );
          } catch (err) {
            if (!isRunStillActive()) break;
            const reason = err instanceof Error ? err.message : String(err);
            failedWorkers.push({ area: entry.area, reason });
          }
        }

        if (failedWorkers.length > 0 && isRunStillActive()) {
          const summary = `Failed areas: ${failedWorkers
            .map((w) => `${w.area} (${w.reason})`)
            .join("; ")}`;
          if (attemptedWorkers > 0 && failedWorkers.length === attemptedWorkers) {
            runError = summary;
          } else {
            partialError = summary;
          }
        }
      }

      // Phase 3: Other-provider confirmation (T6.9c, ADR 0028)
      const reproducedFindings = deps.db
        .select()
        .from(sectestFindings)
        .where(
          and(
            eq(sectestFindings.runId, runId),
            eq(sectestFindings.status, "reproduced"),
          ),
        )
        .all();

      for (const finding of reproducedFindings) {
        if (!isRunStillActive()) break;
        const retestProvider = pickRetestProvider(
          project,
          available,
          finding.foundByProvider,
        );
        try {
          const reply = await runAgentTurn(
            retestProvider,
            buildRetestPrompt(finding),
            "retest",
            finding.area,
          );
          if (!isRunStillActive()) break;
          const decision = parseRetestDecision(reply);
          deps.db
            .update(sectestFindings)
            .set({
              status: decision.confirmed ? "confirmed" : "plausible",
              retestedByProvider: retestProvider,
              ...(decision.notes ? { retestNotes: decision.notes } : {}),
            })
            .where(eq(sectestFindings.id, finding.id))
            .run();
        } catch (err) {
          if (!isRunStillActive()) break;
          const errMsg = err instanceof Error ? err.message : String(err);
          deps.db
            .update(sectestFindings)
            .set({
              status: "plausible",
              retestedByProvider: retestProvider,
              retestNotes: redact(errMsg).slice(0, 1000),
            })
            .where(eq(sectestFindings.id, finding.id))
            .run();
        }
      }
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
    } finally {
      let syncError: string | undefined;
      try {
        (deps.syncFindings ?? syncSectestFindingsToGate)(deps.db, runId);
      } catch (err) {
        syncError = err instanceof Error ? err.message : String(err);
      }
      if (syncError) {
        const syncMsg = `Gate sync failed: ${syncError}`;
        runError = runError ? `${runError}; ${syncMsg}` : syncMsg;
      }
      await completeSecurityTestRun(
        deps,
        projectId,
        runId,
        runError
          ? { status: "error", error: runError }
          : partialError
            ? { status: "done", error: partialError }
            : { status: "done" },
      );
      if (syncError) {
        const currentRow = deps.db
          .select()
          .from(sectestRuns)
          .where(eq(sectestRuns.id, runId))
          .get();
        if (currentRow && (currentRow.status === "stopped" || currentRow.status === "done")) {
          const syncMsg = redact(`Gate sync failed: ${syncError}`);
          const combinedError = currentRow.error
            ? `${currentRow.error}; ${syncMsg}`
            : syncMsg;
          deps.db
            .update(sectestRuns)
            .set({ error: combinedError.slice(0, 2000) })
            .where(eq(sectestRuns.id, runId))
            .run();
        }
      }
    }

    const finalRun = deps.db
      .select()
      .from(sectestRuns)
      .where(eq(sectestRuns.id, runId))
      .get()!;
    const findings = deps.db
      .select()
      .from(sectestFindings)
      .where(eq(sectestFindings.runId, runId))
      .orderBy(desc(sectestFindings.id))
      .all();

    return { run: finalRun, findings };
  })();

  return { run: updatedRun, done };
}

export async function runSecurityTest(
  deps: SectestOrchestratorDeps,
  projectId: number,
  budgetsInput?: Partial<SectestBudgets>,
): Promise<SecurityTestRunResult> {
  const { done } = await startSecurityTest(deps, projectId, budgetsInput);
  return done;
}
