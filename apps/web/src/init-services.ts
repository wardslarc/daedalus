/** Server-only: builds the services object (server.ts calls this before serving). */
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDb, projects, tasks as tasksTable, shapingState } from "@daedalus/db";
import { branchExists } from "@daedalus/git";
import { assertProviderAllowed, effectiveGeminiAllowed, ProfileRuleError, rulesFor, validateProjectSettings } from "@daedalus/core/profiles";
import { evaluateClaudeLimit, evaluateAntigravityQuota } from "@daedalus/core/usage";
import { acceptRelease, acceptVisualResult, ackGate, addChangeRequestTask, addUatItemFromSpec, approveMockDoc, approvePlanDoc, approveSpecDoc, approveTask, beginMockSession, beginPlanSession, beginSpecInterview, closeAllReviews, confirmApprovedMock, createChangeRequest, createChangeRequestFromFinding, createProject, decideChangeRequest, decideFinding, discardTask, ensureQuotaInboxItem, getChangeRequest, getProjectDocsIndex, getReleaseGate, getReleaseState, getReview, getSecurityTestState, getShapingState, getUatAppConfig, getUatReplayResults, getUsageSnapshot, getVisualState, ImportError, importProject, listChangeRequests, listFolders, listInboxItems, listInReviewTasks, listProjectDocs, listUatScripts, markAllInboxRead, markInboxItemRead, markUatItem, mergeKit, quotaWarnKey, realGitOps, recordClaudeRateLimit, recoverGateRunsOnStartup, recoverImpactRunsOnStartup, recoverReleasesOnStartup, recoverReviewsOnStartup, recoverSecurityTestRunsOnStartup, recoverUatSessionsOnStartup, refreshVerifyStage, rejectVisualResult, resolveUatRecordingPath, resolveVisualFilePath, retireUatScript, retryPush, saveIntakeDoc, sendBack, SessionTokenTracker, setAntigravityManualUsage, setChecklistItem, setClaudeWeeklyCap, setUatAppConfig, setVisualScreenList, shipRelease, startCrossReview, startGateRun, startImpactRun, startMilestoneRelease, startScriptRecording, startSecurityTest, startUatSession, startVisualRun, stopAllGateRuns, stopAllImpactRuns, stopAllSecurityTestRuns, stopAllUatSessions, stopSecurityTestRun, stopUatSession, syncPlanTasksToDb, TaskRunner, uatScreenshot, type UatDeps, getWeeklyProviderTokens } from "@daedalus/projects";
import { loadProviders, repoProvidersFile, SessionManager, syncProviders, type AgentSession, checkProviderVersion } from "@daedalus/providers";
import { SERVICES_KEY, type PipelineStage, type Services, type ServicesHolder } from "./services.js";
import { toSessionInfo } from "./ws/channel.js";
import { TerminalManager } from "./terminal.js";
import { resolveUatDeps } from "./uat-e2e-fakes.js";

export type ServicesOptions = { dataDir: string; repoRoot: string; port?: number };

const holder = globalThis as ServicesHolder;

/** Send a stage's kickoff prompt once per session, regardless of startup noise in the backlog. */
function kickoff(session: AgentSession, prompt: string): void {
  if (!session.hasPrompted && !session.isBusy) {
    const turn = session.prompt(prompt);
    turn.catch(() => undefined);
  }
}

export function initServices({ dataDir, repoRoot, port }: ServicesOptions): Services {
  const existing = holder[SERVICES_KEY];
  if (existing) return existing;
  const daedalusPort = port ?? (process.env.DAE_PORT ? Number(process.env.DAE_PORT) : undefined);
  // The providers file is the list of programs Daedalus may launch (T3.1). Validate it
  // before anything else: a broken file stops the server instead of half-loading.
  const providers = loadProviders(process.env.DAE_PROVIDERS_FILE || repoProvidersFile());
  const db = openDb(join(dataDir, "daedalus.db"));
  syncProviders(db, providers);
  const home = process.env.DAE_PROJECTS_HOME || homedir();
  const tokenTracker = new SessionTokenTracker();
  const knownSessionIds = new Set<AgentSession["id"]>();
  // Run logs (T3.6) live with the database, outside the repo; folders 0700, files 0600.
  const sessions = new SessionManager({
    providers,
    runLogDir: join(dataDir, "runs"),
    onUsage: ({ sessionId, providerId, projectId, event }) => {
      if (providerId === "claude" && event.claudeRateLimit) {
        const snap = recordClaudeRateLimit(db, event.claudeRateLimit);
        const state = evaluateClaudeLimit(snap.claude);
        if (state.status === "warning" || state.status === "limited") {
          ensureQuotaInboxItem(db, projectId, {
            providerName: "claude",
            warnKey: quotaWarnKey(state.status, snap.claude.reading, snap.claude.weeklyCapPct),
          });
        }
      }
      if (event.used > 0) {
        tokenTracker.recordUsage(db, sessionId, providerId, event.used);
      }
    },
  });
  sessions.onChange(() => {
    const activeIds = new Set(sessions.list().map((s) => s.id));
    for (const id of knownSessionIds) {
      if (!activeIds.has(id)) {
        tokenTracker.forgetSession(id);
        knownSessionIds.delete(id);
      }
    }
    for (const id of activeIds) {
      knownSessionIds.add(id);
    }
  });
  const terminals = new TerminalManager();
  const runner = new TaskRunner({
    db,
    dataDir,
    sessions,
    providers,
  });
  runner.recoverOnStartup();
  recoverReviewsOnStartup(db);
  recoverGateRunsOnStartup(db);
  recoverUatSessionsOnStartup(db, dataDir);
  recoverSecurityTestRunsOnStartup(db, dataDir);
  recoverImpactRunsOnStartup(db);
  recoverReleasesOnStartup(db);

  const uatDeps: UatDeps = resolveUatDeps(db, dataDir);

  const services: Services = {
    db,
    dataDir,
    repoRoot,
    port: daedalusPort,
    providers,
    sessions,
    runner,
    uatDeps,
    runTask: (projectId, taskCode) => runner.runTask(projectId, taskCode),
    startOwnerTask: (projectId, taskCode) => runner.startOwnerTask(projectId, taskCode),
    checkOwnerTask: (projectId, taskCode) => runner.checkOwnerTask(projectId, taskCode),
    requeueTask: (projectId, taskCode) => runner.requeueTask(projectId, taskCode),
    listRunning: () => runner.listRunning(),
    startSession: async (projectId, providerId) => {
      // The folder and profile come from the database, never from the browser.
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return toSessionInfo(await sessions.start(project, providerId));
    },
    listSessions: () => sessions.list().map(toSessionInfo),
    stopSession: async (id) => {
      const s = sessions.get(id);
      if (!s) throw new ImportError("That session isn't running.", 404);
      await s.stop();
    },
    terminals,
    openTerminal: async (projectId) => {
      // The folder comes from the database, never from the browser.
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return terminals.open(project);
    },
    listTerminals: () => terminals.list(),
    closeTerminal: (id) => terminals.close(id),
    importProject: (input) =>
      importProject(input, {
        db,
        git: realGitOps,
        home,
        forbiddenRoots: [repoRoot, dataDir],
        tmpRoot: tmpdir(),
        today: new Date().toISOString().slice(0, 10),
      }),
    createProject: (input) =>
      createProject(input, {
        db,
        git: realGitOps,
        home,
        today: new Date().toISOString().slice(0, 10),
      }),
    listProjects: async () => {
      const rows = db.select().from(projects).all();
      return Promise.all(
        rows.map(async (p) => {
          let kitPending = false;
          if (existsSync(p.localPath)) {
            try {
              kitPending = await branchExists(p.localPath, "daedalus/kit");
            } catch {
              kitPending = false;
            }
          }
          return {
            ...p,
            kitPending,
          };
        }),
      );
    },
    mergeKit: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return mergeKit(project, { tmpRoot: tmpdir() });
    },
    browseFolders: (opts) =>
      listFolders({
        path: opts?.path,
        home,
        showHidden: opts?.showHidden,
      }),
    updateProjectSettings: async (id, input) => {
      const project = db.select().from(projects).where(eq(projects.id, id)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const requestedGemini = input.geminiAllowed !== undefined ? input.geminiAllowed : project.geminiAllowed;
      const settings = validateProjectSettings(input.profile, { geminiAllowed: requestedGemini });
      const updated = db
        .update(projects)
        .set({
          profile: settings.profile,
          geminiAllowed: settings.geminiAllowed,
        })
        .where(eq(projects.id, id))
        .returning()
        .get();
      // An agent already running on this project must not outlive a setting that forbids it.
      const stoppedSessions: string[] = [];
      for (const session of services.sessions.list()) {
        if (session.project.id !== id) continue;
        try {
          assertProviderAllowed(updated, session.providerId);
        } catch (err) {
          if (!(err instanceof ProfileRuleError)) throw err;
          await session.stop();
          stoppedSessions.push(session.id);
        }
      }
      return { project: updated, stoppedSessions };
    },
    getProjectChat: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const rules = rulesFor(project.profile);
      const effectiveGemini = effectiveGeminiAllowed(project);
      const state = getShapingState(db, projectId, project.localPath, project);
      return {
        ...state,
        project,
        rules: { ...rules, effectiveGemini },
      };
    },
    saveIntake: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return saveIntakeDoc(db, projectId, project.localPath, input, project);
    },
    startSpecInterview: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const { prompt, state } = beginSpecInterview(db, projectId, project.localPath, project);
      let session = sessions.list().find((s) => s.project.id === projectId && s.providerId === "claude");
      if (!session) {
        session = await sessions.start(project, "claude");
      }
      kickoff(session, prompt);
      return { session: toSessionInfo(session), prompt, state };
    },
    approveSpec: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const result = approveSpecDoc(db, projectId, project.localPath, input, project);
      // Stop any running spec interview session on this project to free the session slot for Mock.
      for (const s of sessions.list()) {
        if (s.project.id === projectId && s.providerId === "claude") {
          await s.stop();
        }
      }
      return result;
    },
    startMockSession: async (projectId, providerId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const { prompt, state } = beginMockSession(db, projectId, project.localPath, providerId, project);
      for (const s of sessions.list()) {
        if (s.project.id === projectId && s.providerId !== providerId) {
          await s.stop();
        }
      }
      let session = sessions.list().find((s) => s.project.id === projectId && s.providerId === providerId);
      if (!session) {
        session = await sessions.start(project, providerId);
      }
      kickoff(session, prompt);
      return { session: toSessionInfo(session), prompt, state };
    },
    approveMock: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const result = approveMockDoc(db, projectId, project.localPath, input, project);
      // Stop any running mock session on this project to free the session slot for Step 4 (Plan).
      for (const s of sessions.list()) {
        if (s.project.id === projectId) {
          await s.stop();
        }
      }
      return result;
    },
    startPlanSession: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const { prompt, state } = beginPlanSession(db, projectId, project.localPath, project);
      for (const s of sessions.list()) {
        if (s.project.id === projectId && s.providerId !== "claude") {
          await s.stop();
        }
      }
      let session = sessions.list().find((s) => s.project.id === projectId && s.providerId === "claude");
      if (!session) {
        session = await sessions.start(project, "claude");
      }
      kickoff(session, prompt);
      return { session: toSessionInfo(session), prompt, state };
    },
    approvePlan: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const result = approvePlanDoc(db, projectId, project.localPath, input, project);
      syncPlanTasksToDb(db, projectId, project.localPath);
      for (const s of sessions.list()) {
        if (s.project.id === projectId) {
          await s.stop();
        }
      }
      return result;
    },
    startMilestone: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const result = await startMilestoneRelease(
        db,
        projectId,
        project.localPath,
        {
          version: input?.version,
          defaultBranch: input?.defaultBranch || project.defaultBranch,
        },
        project,
      );
      syncPlanTasksToDb(db, projectId, project.localPath);
      return result;
    },
    getProjectPipeline: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const rules = rulesFor(project.profile);
      const effectiveGemini = effectiveGeminiAllowed(project);
      const shaping = getShapingState(db, projectId, project.localPath, project);
      const { milestones, tasks } = syncPlanTasksToDb(db, projectId, project.localPath);

      let stage: PipelineStage;
      if (!shaping.plan.approved && !shaping.plan.activeMilestone) {
        switch (shaping.currentStep) {
          case "intake": stage = "Intake"; break;
          case "spec": stage = "Spec"; break;
          case "mock": stage = "Mock"; break;
          case "plan": stage = "Plan"; break;
        }
      } else {
        let activeTasks = tasks;
        if (shaping.plan.activeMilestone?.version) {
          const v = shaping.plan.activeMilestone.version.toLowerCase();
          const matchedMilestone = milestones.find(
            (m) => m.code.toLowerCase() === v || m.title.toLowerCase().includes(v),
          );
          if (matchedMilestone) {
            const codes = new Set(matchedMilestone.tasks.map((t) => t.code));
            activeTasks = tasks.filter((t) => codes.has(t.code));
          }
        } else if (milestones.length > 0) {
          const firstM = milestones[0]!;
          const codes = new Set(firstM.tasks.map((t) => t.code));
          activeTasks = tasks.filter((t) => codes.has(t.code));
        }

        refreshVerifyStage(db, projectId);
        const shapingCheck = db.select().from(shapingState).where(eq(shapingState.projectId, projectId)).get();
        if (shapingCheck?.activeMilestoneVerifyStartedAt) {
          stage = "Verify";
        } else if (activeTasks.length > 0 && activeTasks.every((t) => t.status === "done")) {
          stage = "Verify";
        } else if (activeTasks.some((t) => t.status === "in-review")) {
          stage = "Review";
        } else {
          stage = "Build";
        }
      }

      const totalRunning = db
        .select()
        .from(tasksTable)
        .where(eq(tasksTable.status, "running"))
        .all()
        .filter((t) => t.tag !== "you").length;
      const shapingRow = db.select().from(shapingState).where(eq(shapingState.projectId, projectId)).get();
      const activeVer = shapingRow?.activeMilestoneVersion?.toLowerCase();
      const activeCode = shapingRow?.activeMilestoneCode?.toLowerCase();

      const enrichedTasks = tasks.map((t) => {
        const lastCheckOutput = runner.getLastCheckOutput(projectId, t.code);
        const taskMilestone = t.milestoneCode?.toLowerCase();
        const matchesActive = Boolean(
          shapingRow?.activeMilestoneFrozen &&
          taskMilestone &&
          ((activeVer && taskMilestone === activeVer) ||
            (activeCode && taskMilestone === activeCode))
        );

        const isOwner = t.tag === "you";
        let disabledReason: string | null = null;
        if (!t.frozenAt) {
          disabledReason = "Not frozen";
        } else if (!matchesActive) {
          disabledReason = "Not active milestone";
        } else if (!isOwner && totalRunning >= 2) {
          disabledReason = "2 of 2 running";
        }

        const runnable = t.status === "queued" && disabledReason === null;
        let worktreePath: string | null = null;
        if (isOwner && t.status === "running") {
          try {
            worktreePath = runner.getWorktreePath(projectId, t.code);
          } catch {
            worktreePath = null;
          }
        }

        return {
          ...t,
          lastCheckOutput,
          runnable,
          disabledReason,
          worktreePath,
        };
      });

      return {
        project,
        rules: { ...rules, effectiveGemini },
        stage,
        activeMilestone: shaping.plan.activeMilestone,
        milestones,
        tasks: enrichedTasks,
        runningTasksCount: totalRunning,
      };
    },
    getProjectDocs: async (projectId, taskCode) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      try {
        syncPlanTasksToDb(db, projectId, project.localPath);
      } catch {
        // Missing or unreadable PLAN.md should not block viewing existing docs
      }
      const docsIndex = await getProjectDocsIndex(db, projectId, project.localPath, taskCode);
      return {
        project: { id: project.id, name: project.name, profile: project.profile },
        ...docsIndex,
      };
    },
    searchWorkspace: async (activeProjectId) => {
      const allProjects = db.select().from(projects).all();
      const sortedProjects = [...allProjects].sort((a, b) => {
        if (activeProjectId !== undefined) {
          if (a.id === activeProjectId && b.id !== activeProjectId) return -1;
          if (b.id === activeProjectId && a.id !== activeProjectId) return 1;
        }
        return a.id - b.id;
      });
      const cappedProjects = sortedProjects.slice(0, 50);

      const projectById = new Map(allProjects.map((p) => [p.id, p]));
      const existingTasks = db.select().from(tasksTable).all();
      const taskCountByProject = new Map<number, number>();
      for (const t of existingTasks) {
        taskCountByProject.set(t.projectId, (taskCountByProject.get(t.projectId) ?? 0) + 1);
      }

      for (const p of cappedProjects) {
        const shouldSync = p.id === activeProjectId || (taskCountByProject.get(p.id) ?? 0) === 0;
        if (shouldSync) {
          try {
            syncPlanTasksToDb(db, p.id, p.localPath);
          } catch {
            // Missing or invalid PLAN.md should not break quick switcher search
          }
        }
      }

      const freshTasks = db.select().from(tasksTable).all();
      const sortedTasks = [...freshTasks].sort((a, b) => {
        if (activeProjectId !== undefined) {
          if (a.projectId === activeProjectId && b.projectId !== activeProjectId) return -1;
          if (b.projectId === activeProjectId && a.projectId !== activeProjectId) return 1;
        }
        return a.id - b.id;
      });

      const quickProjects = cappedProjects.map((p) => ({
        id: p.id,
        name: p.name,
        profile: p.profile,
        href: `/projects/${p.id}/pipeline`,
      }));

      const quickTasks = sortedTasks.slice(0, 500).map((t) => ({
        projectId: t.projectId,
        projectName: projectById.get(t.projectId)?.name ?? `Project #${t.projectId}`,
        code: t.code,
        title: t.title,
        status: t.status,
        href: `/projects/${t.projectId}/pipeline?task=${encodeURIComponent(t.code)}`,
      }));

      const quickDocs: {
        projectId: number;
        projectName: string;
        name: string;
        path: string;
        href: string;
      }[] = [];

      for (const p of cappedProjects) {
        if (quickDocs.length >= 500) break;
        const { docs } = await listProjectDocs(p.localPath, { includeDates: false });
        for (const d of docs) {
          if (quickDocs.length >= 500) break;
          quickDocs.push({
            projectId: p.id,
            projectName: p.name,
            name: d.name,
            path: d.path,
            href: `/projects/${p.id}/docs?doc=${encodeURIComponent(d.path)}`,
          });
        }
      }

      return {
        projects: quickProjects,
        tasks: quickTasks,
        docs: quickDocs,
      };
    },
    getUsageSnapshot: () => getUsageSnapshot(db),
    setClaudeWeeklyCap: (weeklyCapPct) => setClaudeWeeklyCap(db, weeklyCapPct),
    setAntigravityManualUsage: (input) => setAntigravityManualUsage(db, input),
    listInbox: (includeRead) => listInboxItems(db, { includeRead }),
    markInboxRead: (id) => markInboxItemRead(db, id),
    markAllInboxRead: () => markAllInboxRead(db),
    getProvidersAndUsage: async () => {
      const weeklyTokensMap = getWeeklyProviderTokens(db);
      const providerStatuses = await Promise.all(
        providers.map(async (p) => {
          const ver = await checkProviderVersion(p);
          return {
            id: p.id,
            kind: p.kind,
            roles: [...p.roles],
            allowedProfiles: [...p.allowedProfiles],
            enforcesPermissions: p.enforcesPermissions === true,
            pinnedVersion: p.version,
            installedVersion: ver.installedVersion,
            versionStatus: ver.versionStatus,
            versionError: ver.versionError,
            weeklyTokens: weeklyTokensMap[p.id] ?? 0,
          };
        }),
      );
      const usageSnapshot = getUsageSnapshot(db);
      return {
        providers: providerStatuses,
        usage: usageSnapshot,
        claudeLimit: evaluateClaudeLimit(usageSnapshot.claude),
        antigravityQuota: evaluateAntigravityQuota(usageSnapshot.antigravity),
      };
    },
    getReview: async (projectId, taskCode) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return getReview(db, project, taskCode, { dataDir });
    },
    listInReviewTasks: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return listInReviewTasks(db, projectId);
    },
    approveTask: async (projectId, taskCode, headSha, explanation) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return approveTask(db, project, taskCode, headSha, { dataDir, explanation });
    },
    sendBack: async (projectId, taskCode, notes, headSha) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return sendBack(db, project, taskCode, notes, headSha, { dataDir });
    },
    discardTask: async (projectId, taskCode, headSha) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return discardTask(db, project, taskCode, headSha, { dataDir });
    },
    ackGate: async (projectId, taskCode, gateId, note, headSha, fingerprint) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return ackGate(db, project, taskCode, gateId, note, headSha, fingerprint);
    },
    startCrossReview: async (projectId, taskCode) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const res = await startCrossReview(
        {
          db,
          dataDir,
          sessions,
          providers,
        },
        projectId,
        taskCode,
      );
      return { reviewId: res.reviewId };
    },
    getReleaseGate: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return getReleaseGate(db, project, { dataDir });
    },
    startGateRun: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const res = await startGateRun({ db, dataDir }, projectId);
      return { runId: res.runId };
    },
    decideFinding: async (projectId, findingId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return decideFinding(db, projectId, findingId, input);
    },
    setChecklistItem: async (projectId, itemId, ticked) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return setChecklistItem(db, projectId, itemId, ticked);
    },
    setUatAppConfig: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return setUatAppConfig(db, projectId, input, { daedalusPort });
    },
    getUatAppConfig: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return getUatAppConfig(db, projectId);
    },
    startUatSession: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return startUatSession(uatDeps, projectId);
    },
    stopUatSession: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return stopUatSession(uatDeps, projectId);
    },
    uatScreenshot: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return uatScreenshot(uatDeps, projectId);
    },
    addUatItemFromSpec: async (projectId, text) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return addUatItemFromSpec(uatDeps, projectId, text);
    },
    markUatItem: async (projectId, itemId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return markUatItem(uatDeps, projectId, itemId, input);
    },
    resolveUatRecordingPath: (projectId, sessionId, nameParts) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return resolveUatRecordingPath({ db, dataDir }, projectId, sessionId, nameParts);
    },
    startScriptRecording: async (projectId, target) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const { recording, promise } = await startScriptRecording(uatDeps, projectId, target);
      promise.catch(() => undefined);
      return { recording };
    },
    retireUatScript: async (projectId, scriptId, reason) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return retireUatScript(uatDeps, projectId, scriptId, reason);
    },
    listUatScripts: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return listUatScripts(uatDeps, projectId);
    },
    getUatReplayResults: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return getUatReplayResults(uatDeps, projectId);
    },
    getVisualState: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return getVisualState(uatDeps, projectId);
    },
    startVisualRun: async (projectId) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      const { runId, promise } = await startVisualRun(uatDeps, projectId);
      promise.catch(() => undefined);
      return { runId };
    },
    acceptVisualResult: async (projectId, resultId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return acceptVisualResult(uatDeps, projectId, resultId, input);
    },
    rejectVisualResult: async (projectId, resultId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return rejectVisualResult(uatDeps, projectId, resultId, input);
    },
    setVisualScreenList: async (projectId, screens) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return setVisualScreenList(uatDeps, projectId, screens);
    },
    confirmApprovedMock: async (projectId, input) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return confirmApprovedMock(uatDeps, projectId, input);
    },
    resolveVisualFilePath: (projectId, nameParts) => {
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!project) throw new ImportError("No such project.", 404);
      return resolveVisualFilePath({ db, dataDir }, projectId, nameParts);
    },
    listChangeRequests: async (projectId) => listChangeRequests(db, projectId),
    getChangeRequest: async (projectId, number) => getChangeRequest(db, projectId, number),
    createChangeRequest: async (projectId, input) => createChangeRequest(db, projectId, input),
    createChangeRequestFromFinding: async (projectId, findingId, input) =>
      createChangeRequestFromFinding(db, projectId, findingId, input),
    startImpactRun: async (projectId, number) => {
      const { changeRequestId, number: crNum, promise } = await startImpactRun(
        { db, dataDir, sessions, providers },
        projectId,
        number,
      );
      promise.catch(() => undefined);
      return { changeRequestId, number: crNum };
    },
    decideChangeRequest: async (projectId, number, input) =>
      decideChangeRequest(db, projectId, number, input),
    addChangeRequestTask: async (projectId, number, input) =>
      addChangeRequestTask(db, projectId, number, input),
    getReleaseState: async (projectId) => getReleaseState({ db, dataDir }, projectId),
    acceptRelease: async (projectId, input) => acceptRelease({ db, dataDir }, projectId, input),
    shipRelease: async (projectId, input) => shipRelease({ db, dataDir }, projectId, input),
    retryPush: async (projectId) => retryPush({ db, dataDir }, projectId),
    getSecurityTestState: async (projectId) =>
      getSecurityTestState(
        {
          db,
          availableProviders: providers
            .filter((p) => p.enforcesPermissions === true)
            .map((p) => p.id),
        },
        projectId,
      ),
    startSecurityTest: async (projectId, budgets) => {
      const started = await startSecurityTest(
        {
          db,
          dataDir,
          sessions,
          availableProviders: providers
            .filter((p) => p.enforcesPermissions === true)
            .map((p) => p.id),
        },
        projectId,
        budgets,
      );
      started.done.catch(() => undefined);
      return started.run;
    },
    stopSecurityTest: async (projectId) => stopSecurityTestRun({ db, dataDir }, projectId),
  };
  holder[SERVICES_KEY] = services;
  return services;
}

/** Stop every agent, close the database and forget the instance (shutdown and tests). */
export async function closeServices(): Promise<void> {
  const services = holder[SERVICES_KEY];
  delete holder[SERVICES_KEY];
  if (!services) return;
  try {
    await Promise.all([
      services.terminals.closeAll(),
      services.runner.stopAll(),
      closeAllReviews(services.db),
      stopAllGateRuns(services.db, services.dataDir),
      stopAllUatSessions(services.db, services.dataDir),
      stopAllSecurityTestRuns(services.db, services.dataDir),
      stopAllImpactRuns(services.db),
    ]);
  } finally {
    services.db.$client.close();
  }
}
