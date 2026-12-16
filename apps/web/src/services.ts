/**
 * Process-wide services, read by Next.js route handlers. Built once by server.ts (see
 * init-services.ts), which runs under tsx and loads the workspace packages directly.
 * This file has only type imports, so Next.js never bundles those packages; route
 * handlers reach them through this object on globalThis (Symbol.for key, so it also
 * survives Next's dev reloads).
 */
import type { DaedalusDb, gateFindings, projects, releases, SectestBudgets, sectestRuns, tasks, uatAppConfig, uatItems, uatMarks, uatReplayRuns, uatScripts, uatSessions, visualReferences } from "@daedalus/db";
import type { AcceptVisualResultInput, AddChangeRequestTaskInput, ApprovedMockInfo, ApproveMockInput, ApprovePlanInput, ApproveSpecInput, BrowseResult, ChangeRequestWithTasks, CheckOwnerTaskResult, ConfirmApprovedMockInput, CreateChangeRequestInput, CreateInput, createProject, DecideChangeRequestInput, ImportInput, importProject, InboxItem, MarkUatItemInput, mergeKit, MilestoneState, MockApproval, ParsedMilestone, PipelineTask, ProjectDocsInfo, RejectVisualResultInput, ReleaseGateData, ReleaseShipState, RequeueTaskResult, ReviewData, RunTaskResult, SaveIntakeInput, SecurityTestState, ShapingState, StartMilestoneInput, StartOwnerTaskResult, StartRecordingTarget, TaskRunner, UatDeps, UatRecordingState, UatReplayResultItem, UatScriptInfo, VisualGateData, VisualResultItem, VisualScreen, VisualScreenInput } from "@daedalus/projects";
import type { ProfileRules } from "@daedalus/core/profiles";
import type { TaskStatus } from "@daedalus/core/task-state";
import type { AntigravityQuotaState, ClaudeLimitState, UsageSnapshot } from "@daedalus/core/usage";
import type { ProviderEntry, SessionManager } from "@daedalus/providers";
import type { SessionInfo, TerminalInfo } from "./ws/protocol.js";
import type { TerminalManager } from "./terminal.js";

export type ProjectWithKit = typeof projects.$inferSelect & {
  kitPending: boolean;
};

export type ProjectChatInfo = ShapingState & {
  project: typeof projects.$inferSelect;
  rules: ProfileRules & { effectiveGemini: boolean };
};

export type PipelineStage = "Intake" | "Spec" | "Mock" | "Plan" | "Build" | "Review" | "Verify" | "Ship";

export type EnrichedPipelineTask = PipelineTask & {
  lastCheckOutput?: string | null;
  runnable?: boolean;
  disabledReason?: string | null;
  worktreePath?: string | null;
};

export type ProjectPipelineInfo = {
  project: typeof projects.$inferSelect;
  rules: ProfileRules & { effectiveGemini: boolean };
  stage: PipelineStage;
  activeMilestone: MilestoneState | null;
  milestones: ParsedMilestone[];
  tasks: EnrichedPipelineTask[];
  runningTasksCount?: number;
};

export type ProjectDocsApiResponse = {
  project: { id: number; name: string; profile: string };
} & ProjectDocsInfo;

export type QuickSwitchProject = {
  id: number;
  name: string;
  profile: string;
  href: string;
};

export type QuickSwitchTask = {
  projectId: number;
  projectName: string;
  code: string;
  title: string;
  status: string;
  href: string;
};

export type QuickSwitchDoc = {
  projectId: number;
  projectName: string;
  name: string;
  path: string;
  href: string;
};

export type QuickSwitchIndex = {
  projects: QuickSwitchProject[];
  tasks: QuickSwitchTask[];
  docs: QuickSwitchDoc[];
};

export type ProviderStatusEntry = {
  id: string;
  kind: "acp" | "cli";
  roles: string[];
  allowedProfiles: string[];
  enforcesPermissions: boolean;
  pinnedVersion: string;
  installedVersion: string | null;
  versionStatus: "ok" | "mismatch" | "unknown";
  versionError: string | null;
  weeklyTokens: number;
};

export type ProvidersUsageResponse = {
  providers: ProviderStatusEntry[];
  usage: UsageSnapshot;
  claudeLimit: ClaudeLimitState;
  antigravityQuota: AntigravityQuotaState;
};

export type UpdateSettingsInput = {
  profile: string;
  geminiAllowed?: unknown;
};

export type Services = SessionServices & {
  db: DaedalusDb;
  dataDir: string;
  repoRoot: string;
  port?: number;
  /** Validated providers.json: the only agents Daedalus may launch (T3.1). */
  providers: readonly ProviderEntry[];
  /** Running agent sessions (T3.2); stopped by closeServices on shutdown. */
  sessions: SessionManager;
  importProject(input: ImportInput): ReturnType<typeof importProject>;
  createProject(input: CreateInput): ReturnType<typeof createProject>;
  listProjects(): Promise<ProjectWithKit[]>;
  /** Browse folders on the server (WSL filesystem and /mnt/* drives) for the Import dialog. */
  browseFolders(opts?: { path?: string; showHidden?: boolean }): BrowseResult;
  /** Merge daedalus/kit into the project's default branch (T2.9). 404 if no such project. */
  mergeKit(projectId: number): ReturnType<typeof mergeKit>;
  /** Update project settings (T2.7). 404 if no such project. Stops agents the new settings forbid. */
  updateProjectSettings(
    id: number,
    input: UpdateSettingsInput,
  ): Promise<{ project: typeof projects.$inferSelect; stoppedSessions: string[] }>;
  /** Get project chat info, profile rules and shaping state (T4.1). 404 if no such project. */
  getProjectChat(projectId: number): Promise<ProjectChatInfo>;
  /** Save docs/INTAKE.md safely into project docs/ (T4.1). 404 if no such project. */
  saveIntake(projectId: number, input: SaveIntakeInput): Promise<ShapingState & { ok: true; content: string }>;
  /** Start or resume the guided Claude Spec interview session for a project (T4.2). 404 if no such project. */
  startSpecInterview(projectId: number): Promise<{ session: SessionInfo; prompt: string; state: ShapingState }>;
  /** Validate and approve docs/SPEC.md (requires ## Verify) to advance to Mock (T4.2). 404 if no such project. */
  approveSpec(projectId: number, input?: ApproveSpecInput): Promise<ShapingState & { ok: true; content: string }>;
  /** Start or resume the Mock session with the chosen provider (T4.3). 404 if no such project; 403 profile rules. */
  startMockSession(
    projectId: number,
    providerId: string,
  ): Promise<{ session: SessionInfo; prompt: string; state: ShapingState }>;
  /** Validate and approve docs/mock.html with published artifact link and approver (T4.3). 404 if no such project. */
  approveMock(
    projectId: number,
    input: ApproveMockInput,
  ): Promise<ShapingState & { ok: true; approval: MockApproval }>;
  /** Start or resume the Claude Plan generation session for a project (T4.4). 404 if no such project. */
  startPlanSession(projectId: number): Promise<{ session: SessionInfo; prompt: string; state: ShapingState }>;
  /** Validate and save/approve docs/PLAN.md (T4.4). 404 if no such project. */
  approvePlan(
    projectId: number,
    input?: ApprovePlanInput,
  ): Promise<ShapingState & { ok: true; content: string }>;
  /** Start a milestone: create release branch daedalus/release-<version> from defaultBranch and freeze scope (T4.4). */
  startMilestone(
    projectId: number,
    input?: StartMilestoneInput,
  ): Promise<ShapingState & { ok: true; milestone: MilestoneState }>;
  /** Get project pipeline, milestone tasks, and stage (T5.1). 404 if no such project. */
  getProjectPipeline(projectId: number): Promise<ProjectPipelineInfo>;
  /** Get project docs index, backlinks, graph, and warnings (T7.2). 404 if no such project. */
  getProjectDocs(projectId: number, taskCode?: string): Promise<ProjectDocsApiResponse>;
  /** Search projects, tasks, and docs for the quick switcher (T7.3). */
  searchWorkspace(projectId?: number): Promise<QuickSwitchIndex>;
  /** Get current Claude rate-limit and Antigravity manual usage snapshot (T8.1). */
  getUsageSnapshot(): UsageSnapshot;
  /** Set owner's Claude weekly cap percentage (1-100 or null) (T8.1). */
  setClaudeWeeklyCap(weeklyCapPct: number | null): UsageSnapshot;
  /** Set Antigravity manual quota percentage and/or usedUp mark (T8.1). */
  setAntigravityManualUsage(input: { percentage?: number | null; usedUp?: boolean }): UsageSnapshot;
  /** List inbox items and unread count (T8.2). */
  listInbox(includeRead?: boolean): { items: InboxItem[]; unreadCount: number };
  /** Mark a single inbox item read (T8.2). */
  markInboxRead(id: number): InboxItem;
  /** Mark all inbox items read (T8.2). */
  markAllInboxRead(): { updated: number };
  /** Get provider versions, permission status, weekly tokens, and usage/quota snapshot (T8.3). */
  getProvidersAndUsage(): Promise<ProvidersUsageResponse>;
  /** Run a task in an isolated worktree with automated check execution (T5.3). */
  runTask(projectId: number, taskCode: string): Promise<RunTaskResult>;
  /** Start an owner task ([you]) in an isolated worktree (T5.4). */
  startOwnerTask(projectId: number, taskCode: string): Promise<StartOwnerTaskResult>;
  /** Run check for a running owner task ([you]) and commit on pass (T5.4). */
  checkOwnerTask(projectId: number, taskCode: string): Promise<CheckOwnerTaskResult>;
  /** Abandon a running owner task or requeue a check-failed task (T5.4). */
  requeueTask(projectId: number, taskCode: string): Promise<RequeueTaskResult>;
  /** List running tasks across all projects (T5.3). */
  listRunning(): Array<{ projectId: number; taskCode: string; taskId: number }>;
  /** Task runner instance (T5.3). */
  runner: TaskRunner;
  /** Resolved UAT dependencies (real in normal servers, e2e fakes only in temp dae-e2e-* dataDir). */
  uatDeps?: UatDeps;
  /** Get review data for a task (T6.1). 404 if no such project or task. */
  getReview(projectId: number, taskCode: string): Promise<ReviewData>;
  /** List all in-review tasks for a project (T6.1). 404 if no such project. */
  listInReviewTasks(projectId: number): Promise<Array<typeof tasks.$inferSelect>>;
  /** Approve task into release branch (T6.1, T8.4). */
  approveTask(
    projectId: number,
    taskCode: string,
    headSha: string,
    explanation?: string,
  ): Promise<{ sha: string; status: TaskStatus }>;
  /** Send back task with notes (T6.1). */
  sendBack(projectId: number, taskCode: string, notes: string, headSha: string): Promise<{ status: TaskStatus }>;
  /** Discard task, delete branch and worktree, clear notes (T6.1). */
  discardTask(projectId: number, taskCode: string, headSha: string): Promise<{ status: TaskStatus }>;
  /** Acknowledge a needs-ack gate (T6.1). */
  ackGate(
    projectId: number,
    taskCode: string,
    gateId: string,
    note: string,
    headSha: string,
    fingerprint: string,
  ): Promise<{ gate: string; note: string; ackedAt: string; headSha?: string | null; itemsSha256?: string | null }>;
  /** Start a cross-review on an in-review task (T6.2). */
  startCrossReview(projectId: number, taskCode: string): Promise<{ reviewId: number }>;
  /** Get release gate status, checks, findings, and ship checklist (T6.3). */
  getReleaseGate(projectId: number): Promise<ReleaseGateData>;
  /** Start a background gate run (T6.3). 409 if verify not started or already running. */
  startGateRun(projectId: number): Promise<{ runId: number }>;
  /** Decide an outcome for a gate finding (fix-task, accept, defer) (T6.3). */
  decideFinding(
    projectId: number,
    findingId: number,
    input: { outcome: string; reason?: string; checkCommand?: string },
  ): Promise<{ finding: typeof gateFindings.$inferSelect; task?: typeof tasks.$inferSelect }>;
  /** Toggle or set a ship checklist item (T6.3). */
  setChecklistItem(
    projectId: number,
    itemId: string,
    ticked: boolean,
  ): Promise<{ itemId: string; ticked: boolean }>;
  /** Set UAT app config (T6.4). */
  setUatAppConfig(
    projectId: number,
    input: { startCommand: string; appUrl: string },
  ): Promise<typeof uatAppConfig.$inferSelect>;
  /** Get UAT app config (T6.4). */
  getUatAppConfig(projectId: number): Promise<typeof uatAppConfig.$inferSelect | null>;
  /** Start a UAT session with recorded browser (T6.4). */
  startUatSession(projectId: number): Promise<typeof uatSessions.$inferSelect>;
  /** Stop a UAT session (T6.4). */
  stopUatSession(projectId: number): Promise<typeof uatSessions.$inferSelect>;
  /** Take a screenshot from the active UAT browser (T6.4). */
  uatScreenshot(projectId: number): Promise<{ path: string; name: string }>;
  /** Add a UAT item from approved spec (T6.4). */
  addUatItemFromSpec(projectId: number, text: string): Promise<typeof uatItems.$inferSelect>;
  /** Mark a UAT item pass or fail (T6.4). */
  markUatItem(
    projectId: number,
    itemId: number,
    input: MarkUatItemInput,
  ): Promise<{
    mark: typeof uatMarks.$inferSelect;
    task?: typeof tasks.$inferSelect;
    finding?: typeof gateFindings.$inferSelect;
  }>;
  /** Resolve a recorded UAT file path and content type (T6.4). */
  resolveUatRecordingPath(
    projectId: number,
    sessionId: string,
    nameParts: string[],
  ): { path: string; contentType: string; attachment: boolean };
  /** Start Playwright codegen recording for an item or script replacement (T6.5). */
  startScriptRecording(
    projectId: number,
    target: StartRecordingTarget,
  ): Promise<{ recording: UatRecordingState }>;
  /** Retire an active UAT script with a written reason (T6.5). */
  retireUatScript(
    projectId: number,
    scriptId: number,
    reason: string,
  ): Promise<typeof uatScripts.$inferSelect>;
  /** List saved UAT scripts with text and last result (T6.5). */
  listUatScripts(projectId: number): Promise<UatScriptInfo[]>;
  /** Get UAT script replay runs and latest results (T6.5). */
  getUatReplayResults(projectId: number): Promise<{
    latestRun: typeof uatReplayRuns.$inferSelect | null;
    runs: Array<typeof uatReplayRuns.$inferSelect>;
    results: UatReplayResultItem[];
  }>;
  /** Get visual diff state for the active release (T6.6). */
  getVisualState(projectId: number): Promise<VisualGateData>;
  /** Start a visual diff run ("Run again") inside an active UAT session (T6.6). */
  startVisualRun(projectId: number): Promise<{ runId: number }>;
  /** Accept a visual diff result and update its reference PNG (T6.6). */
  acceptVisualResult(
    projectId: number,
    resultId: number,
    input: AcceptVisualResultInput,
  ): Promise<{ result: VisualResultItem; reference: typeof visualReferences.$inferSelect }>;
  /** Reject a visual diff result and log a blocking gate finding (T6.6). */
  rejectVisualResult(
    projectId: number,
    resultId: number,
    input: RejectVisualResultInput,
  ): Promise<{
    result: VisualResultItem;
    finding: typeof gateFindings.$inferSelect;
    task?: typeof tasks.$inferSelect;
  }>;
  /** Save the owner-typed fallback visual screen list (T6.6). */
  setVisualScreenList(projectId: number, screens: VisualScreenInput[]): Promise<VisualScreen[]>;
  /** Confirm the release head docs/mock.html for pre-T6.6 milestones (T6.6). */
  confirmApprovedMock(projectId: number, input: ConfirmApprovedMockInput): Promise<ApprovedMockInfo>;
  /** Resolve a visual PNG file path inside <dataDir>/visual/<projectId>/ (T6.6). */
  resolveVisualFilePath(
    projectId: number,
    nameParts: string[],
  ): { path: string; contentType: string };
  /** List change requests for a project, newest first (T6.7). */
  listChangeRequests(projectId: number): Promise<ChangeRequestWithTasks[]>;
  /** Get a single change request CR-<n> (T6.7). */
  getChangeRequest(projectId: number, number: number): Promise<ChangeRequestWithTasks>;
  /** Create a change request (T6.7). */
  createChangeRequest(
    projectId: number,
    input: CreateChangeRequestInput,
  ): Promise<ChangeRequestWithTasks>;
  /** Create a change request from an eligible open gate finding (T6.7). */
  createChangeRequestFromFinding(
    projectId: number,
    findingId: number,
    input?: { askedBy?: string },
  ): Promise<{ changeRequest: ChangeRequestWithTasks; finding: typeof gateFindings.$inferSelect }>;
  /** Start a read-only Claude impact analysis for CR-<n> (T6.7). */
  startImpactRun(
    projectId: number,
    number: number,
  ): Promise<{ changeRequestId: number; number: number }>;
  /** Decide a change request once (next, reject, into-current) (T6.7). */
  decideChangeRequest(
    projectId: number,
    number: number,
    input: DecideChangeRequestInput,
  ): Promise<ChangeRequestWithTasks>;
  /** Add a frozen queued CR task CR<n>-<k> to an accepted-current CR (T6.7). */
  addChangeRequestTask(
    projectId: number,
    number: number,
    input: AddChangeRequestTaskInput,
  ): Promise<{ task: typeof tasks.$inferSelect; changeRequest: ChangeRequestWithTasks }>;
  /** Get ship state and profile ship plan for a project (T6.8). */
  getReleaseState(projectId: number): Promise<ReleaseShipState>;
  /** Accept a passing release at an exact commit SHA (T6.8). */
  acceptRelease(projectId: number, input: { headSha: string }): Promise<typeof releases.$inferSelect>;
  /** Ship an accepted release by profile (T6.8). */
  shipRelease(projectId: number, input?: { localOnly?: boolean }): Promise<typeof releases.$inferSelect>;
  /** Retry a failed remote push without re-merging (T6.8). */
  retryPush(projectId: number): Promise<typeof releases.$inferSelect>;
  /** Get security test preview (budgets, providers), latest run, and reproduced findings (T6.9b). */
  getSecurityTestState(projectId: number): Promise<SecurityTestState>;
  /** Start an agent security test run on the throwaway instance (T6.9b). */
  startSecurityTest(projectId: number, budgets?: Partial<SectestBudgets>): Promise<typeof sectestRuns.$inferSelect>;
  /** Stop an active security test run (T6.9b). */
  stopSecurityTest(projectId: number): Promise<typeof sectestRuns.$inferSelect>;
};

export type SessionServices = {
  /** Start an agent on a project from the database (T3.3). 404 no project; 403 profile rules; 409 full. */
  startSession(projectId: number, providerId: string): Promise<SessionInfo>;
  listSessions(): SessionInfo[];
  /** 404 if no such session. */
  stopSession(id: string): Promise<void>;
  /** Free terminals (T3.7). */
  terminals: TerminalManager;
  /** Open a shell in a project folder from the database. 404 no project or folder; 409 two open. */
  openTerminal(projectId: number): Promise<TerminalInfo>;
  listTerminals(): TerminalInfo[];
  /** 404 if no such terminal. */
  closeTerminal(id: string): Promise<void>;
};

export const SERVICES_KEY = Symbol.for("daedalus.services");
export type ServicesHolder = { [SERVICES_KEY]?: Services };

export function getServices(): Services {
  const services = (globalThis as ServicesHolder)[SERVICES_KEY];
  if (!services) throw new Error("Daedalus services are not initialised: start the app with `pnpm dae`.");
  return services;
}
