import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  integer,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  localPath: text("local_path").notNull().unique(),
  profile: text("profile", { enum: ["work", "client", "personal"] }).notNull(),
  gitHost: text("git_host"),
  gitRemote: text("git_remote"),
  defaultBranch: text("default_branch").notNull().default("main"),
  geminiAllowed: integer("gemini_allowed", { mode: "boolean" })
    .notNull()
    .default(false),
  origin: text("origin", { enum: ["imported", "created"] })
    .notNull()
    .default("imported"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
},
(table) => [
  check("projects_profile_check", sql`${table.profile} in ('work', 'client', 'personal')`),
]);

export const providers = sqliteTable(
  "providers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull().unique(),
    kind: text("kind", { enum: ["acp", "cli"] }).notNull(),
    launchCommand: text("launch_command").notNull(),
    roles: text("roles", { mode: "json" }).$type<string[]>().notNull(),
    allowedProfiles: text("allowed_profiles", { mode: "json" })
      .$type<string[]>()
      .notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check("providers_kind_check", sql`${table.kind} in ('acp', 'cli')`),
  ],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    title: text("title").notNull(),
    tag: text("tag"),
    checkCommand: text("check_command"),
    status: text("status").notNull().default("queued"),
    linkedSpecSections: text("linked_spec_sections", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    attempts: integer("attempts").notNull().default(0),
    branch: text("branch"),
    frozenAt: text("frozen_at"),
    milestoneCode: text("milestone_code"),
    reviewNotes: text("review_notes"),
    description: text("description"),
    changeRequestId: integer("change_request_id"),
    learningExplanation: text("learning_explanation"),
    learningCommitSha: text("learning_commit_sha"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    unique("tasks_project_id_code_unique").on(table.projectId, table.code),
    foreignKey({
      name: "tasks_change_request_id_fk",
      columns: [table.changeRequestId],
      foreignColumns: [changeRequests.id],
    }).onDelete("set null"),
  ],
);

export const runs = sqliteTable(
  "runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    providerId: integer("provider_id")
      .references(() => providers.id, { onDelete: "restrict" }),
    role: text("role", { enum: ["implement", "review", "chat"] }).notNull(),
    start: text("start")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    end: text("end"),
    exitStatus: integer("exit_status"),
    logPath: text("log_path"),
    usageEstimate: text("usage_estimate", { mode: "json" }),
    checkExitCode: integer("check_exit_code"),
    checkOutput: text("check_output"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "runs_role_check",
      sql`${table.role} in ('implement', 'review', 'chat')`,
    ),
  ],
);

export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  taskId: integer("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  reviewer: text("reviewer").notNull(),
  status: text("status").notNull().default("running"),
  headSha: text("head_sha"),
  findings: text("findings").notNull(),
  claudeTriage: text("claude_triage"),
  ownerDecision: text("owner_decision"),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  error: text("error"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

export const reviewAcks = sqliteTable(
  "review_acks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    gate: text("gate").notNull(),
    ackedAt: text("acked_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    note: text("note").notNull(),
    headSha: text("head_sha"),
    itemsSha256: text("items_sha256"),
  },
  (table) => [
    unique("review_acks_task_id_gate_unique").on(table.taskId, table.gate),
  ],
);


export const usage = sqliteTable(
  "usage",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    providerId: integer("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    week: text("week").notNull(),
    amountUsed: integer("amount_used").notNull().default(0),
    limit: integer("limit"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    unique("usage_provider_id_week_unique").on(table.providerId, table.week),
  ],
);

export const inbox = sqliteTable(
  "inbox",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["review", "approval", "failed_check", "quota"],
    }).notNull(),
    link: text("link").notNull(),
    read: integer("read", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "inbox_kind_check",
      sql`${table.kind} in ('review', 'approval', 'failed_check', 'quota')`,
    ),
  ],
);

export const docNodes = sqliteTable("doc_nodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  path: text("path").notNull(),
  heading: text("heading"),
  slug: text("slug"),
  content: text("content"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

export const docLinks = sqliteTable("doc_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceNodeId: integer("source_node_id")
    .notNull()
    .references(() => docNodes.id, { onDelete: "cascade" }),
  targetNodeId: integer("target_node_id").references(() => docNodes.id, {
    onDelete: "set null",
  }),
  rawTarget: text("raw_target").notNull(),
  isEmbed: integer("is_embed", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

export const shapingState = sqliteTable("shaping_state", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .unique()
    .references(() => projects.id, { onDelete: "cascade" }),
  intakeCompletedAt: text("intake_completed_at"),
  specApprovedAt: text("spec_approved_at"),
  mockProviderId: text("mock_provider_id"),
  mockArtifactUrl: text("mock_artifact_url"),
  mockApprovedBy: text("mock_approved_by"),
  mockApprovedAt: text("mock_approved_at"),
  mockApprovedSha256: text("mock_approved_sha256"),
  planApprovedAt: text("plan_approved_at"),
  planApprovedSha256: text("plan_approved_sha256"),
  activeMilestoneVersion: text("active_milestone_version"),
  activeMilestoneCode: text("active_milestone_code"),
  activeMilestoneBranch: text("active_milestone_branch"),
  activeMilestoneStartedAt: text("active_milestone_started_at"),
  activeMilestoneFrozen: integer("active_milestone_frozen", { mode: "boolean" }),
  activeMilestoneVerifyStartedAt: text("active_milestone_verify_started_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

export type GateCheckStatus = "pass" | "fail" | "error" | "not-applicable";

export type GateCheckResult = {
  status: GateCheckStatus;
  detail?: string;
};

export type GateRunChecks = {
  secrets?: GateCheckResult;
  dependencies?: GateCheckResult;
  securityTests?: GateCheckResult;
  checklist?: GateCheckResult;
  uat?: GateCheckResult;
  visual?: GateCheckResult;
  changeRequests?: GateCheckResult;
};

export const gateRuns = sqliteTable(
  "gate_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    headSha: text("head_sha").notNull(),
    defaultSha: text("default_sha"),
    status: text("status", { enum: ["running", "done", "error"] }).notNull(),
    checks: text("checks", { mode: "json" }).$type<GateRunChecks>(),
    error: text("error"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    finishedAt: text("finished_at"),
  },
  (table) => [
    check(
      "gate_runs_status_check",
      sql`${table.status} in ('running', 'done', 'error')`,
    ),
  ],
);

export const gateFindings = sqliteTable(
  "gate_findings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    check: text("check", {
      enum: ["secrets", "dependencies", "security-tests", "uat", "visual"],
    }).notNull(),
    fingerprint: text("fingerprint").notNull(),
    severity: text("severity", {
      enum: ["critical", "high", "moderate", "low"],
    }).notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    location: text("location"),
    blocking: integer("blocking", { mode: "boolean" }).notNull(),
    state: text("state", { enum: ["open", "resolved"] })
      .notNull()
      .default("open"),
    outcome: text("outcome", { enum: ["fix-task", "accept", "defer", "change-request"] }),
    reason: text("reason"),
    fixTaskId: integer("fix_task_id").references((): AnySQLiteColumn => tasks.id, {
      onDelete: "set null",
    }),
    sectestFindingId: integer("sectest_finding_id").references(
      (): AnySQLiteColumn => sectestFindings.id,
      { onDelete: "set null" },
    ),
    needsManualRetest: integer("needs_manual_retest", { mode: "boolean" })
      .notNull()
      .default(false),
    decidedAt: text("decided_at"),
    firstSeenRunId: integer("first_seen_run_id").references(() => gateRuns.id, {
      onDelete: "set null",
    }),
    lastSeenRunId: integer("last_seen_run_id").references(() => gateRuns.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "gate_findings_check_check",
      sql`${table.check} in ('secrets', 'dependencies', 'security-tests', 'uat', 'visual')`,
    ),
    check(
      "gate_findings_severity_check",
      sql`${table.severity} in ('critical', 'high', 'moderate', 'low')`,
    ),
    check(
      "gate_findings_state_check",
      sql`${table.state} in ('open', 'resolved')`,
    ),
    check(
      "gate_findings_outcome_check",
      sql`${table.outcome} is null or ${table.outcome} in ('fix-task', 'accept', 'defer', 'change-request')`,
    ),
    unique("gate_findings_project_id_release_version_fingerprint_unique").on(
      table.projectId,
      table.releaseVersion,
      table.fingerprint,
    ),
  ],
);

export const securityTests = sqliteTable(
  "security_tests",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    path: text("path").notNull(),
    sha256: text("sha256").notNull(),
    command: text("command").notNull(),
    kind: text("kind", { enum: ["command", "proof"] })
      .notNull()
      .default("command"),
    proof: text("proof", { mode: "json" }).$type<SectestProof | null>(),
    sectestFindingId: integer("sectest_finding_id").references(
      () => sectestFindings.id,
      { onDelete: "set null" },
    ),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "security_tests_kind_check",
      sql`${table.kind} in ('command', 'proof')`,
    ),
  ],
);

export const shipChecklistTicks = sqliteTable(
  "ship_checklist_ticks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    itemId: text("item_id").notNull(),
    tickedAt: text("ticked_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    unique("ship_checklist_ticks_project_id_release_version_item_id_unique").on(
      table.projectId,
      table.releaseVersion,
      table.itemId,
    ),
  ],
);

export const uatItems = sqliteTable(
  "uat_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    position: integer("position").notNull(),
    text: text("text").notNull(),
    source: text("source", { enum: ["plan", "spec"] }).notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check("uat_items_source_check", sql`${table.source} in ('plan', 'spec')`),
    unique("uat_items_project_id_release_version_position_unique").on(
      table.projectId,
      table.releaseVersion,
      table.position,
    ),
  ],
);

export const uatMarks = sqliteTable(
  "uat_marks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    itemId: integer("item_id")
      .notNull()
      .references(() => uatItems.id, { onDelete: "cascade" }),
    result: text("result", { enum: ["pass", "fail"] }).notNull(),
    note: text("note"),
    kind: text("kind", { enum: ["bug", "change"] }),
    headSha: text("head_sha").notNull(),
    sessionId: text("session_id"),
    fixTaskId: integer("fix_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    findingId: integer("finding_id").references(() => gateFindings.id, {
      onDelete: "set null",
    }),
    markedAt: text("marked_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check("uat_marks_result_check", sql`${table.result} in ('pass', 'fail')`),
    check("uat_marks_kind_check", sql`${table.kind} is null or ${table.kind} in ('bug', 'change')`),
  ],
);

export const uatAppConfig = sqliteTable("uat_app_config", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .unique()
    .references(() => projects.id, { onDelete: "cascade" }),
  startCommand: text("start_command").notNull(),
  appUrl: text("app_url").notNull(),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});

export const uatSessions = sqliteTable(
  "uat_sessions",
  {
    id: text("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    headSha: text("head_sha").notNull(),
    status: text("status", {
      enum: ["starting", "running", "stopped", "error"],
    }).notNull(),
    error: text("error"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    endedAt: text("ended_at"),
  },
  (table) => [
    check(
      "uat_sessions_status_check",
      sql`${table.status} in ('starting', 'running', 'stopped', 'error')`,
    ),
    uniqueIndex("uat_sessions_active_project_unique")
      .on(table.projectId)
      .where(sql`${table.status} in ('starting', 'running')`),
  ],
);

export const uatScripts = sqliteTable(
  "uat_scripts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    itemId: integer("item_id").references(() => uatItems.id, {
      onDelete: "set null",
    }),
    itemText: text("item_text").notNull(),
    releaseVersion: text("release_version").notNull(),
    recordedOrigin: text("recorded_origin").notNull(),
    headSha: text("head_sha").notNull(),
    sessionId: text("session_id").references(() => uatSessions.id, {
      onDelete: "set null",
    }),
    scriptText: text("script_text").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status", { enum: ["draft", "active", "retired"] })
      .notNull()
      .default("draft"),
    retiredReason: text("retired_reason"),
    replacedBy: integer("replaced_by"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "uat_scripts_status_check",
      sql`${table.status} in ('draft', 'active', 'retired')`,
    ),
    foreignKey({
      name: "uat_scripts_replaced_by_fk",
      columns: [table.replacedBy],
      foreignColumns: [table.id],
    }).onDelete("set null"),
  ],
);

export const uatReplayRuns = sqliteTable(
  "uat_replay_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => uatSessions.id, {
      onDelete: "set null",
    }),
    releaseVersion: text("release_version").notNull(),
    headSha: text("head_sha").notNull(),
    kind: text("kind", { enum: ["full", "single"] })
      .notNull()
      .default("full"),
    status: text("status", {
      enum: ["running", "passed", "failed", "error"],
    }).notNull(),
    totalScripts: integer("total_scripts").notNull().default(0),
    passedScripts: integer("passed_scripts").notNull().default(0),
    failedScripts: integer("failed_scripts").notNull().default(0),
    error: text("error"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    finishedAt: text("finished_at"),
  },
  (table) => [
    check(
      "uat_replay_runs_kind_check",
      sql`${table.kind} in ('full', 'single')`,
    ),
    check(
      "uat_replay_runs_status_check",
      sql`${table.status} in ('running', 'passed', 'failed', 'error')`,
    ),
  ],
);

export const uatReplayResults = sqliteTable(
  "uat_replay_results",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => uatReplayRuns.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    scriptId: integer("script_id")
      .notNull()
      .references(() => uatScripts.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["passed", "failed", "error"] }).notNull(),
    detail: text("detail"),
    tracePath: text("trace_path"),
    durationMs: integer("duration_ms"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "uat_replay_results_status_check",
      sql`${table.status} in ('passed', 'failed', 'error')`,
    ),
  ],
);

export const approvedMocks = sqliteTable(
  "approved_mocks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    html: text("html").notNull(),
    sha256: text("sha256").notNull(),
    source: text("source", { enum: ["start-milestone", "owner-confirmed"] }).notNull(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: text("confirmed_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "approved_mocks_source_check",
      sql`${table.source} in ('start-milestone', 'owner-confirmed')`,
    ),
    unique("approved_mocks_project_id_release_version_unique").on(
      table.projectId,
      table.releaseVersion,
    ),
  ],
);

export const visualScreenLists = sqliteTable(
  "visual_screen_lists",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    appPath: text("app_path").notNull(),
    mockAnchor: text("mock_anchor"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    unique("visual_screen_lists_project_release_name_unique").on(
      table.projectId,
      table.releaseVersion,
      table.name,
    ),
  ],
);

export const visualReferences = sqliteTable(
  "visual_references",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    screenName: text("screen_name").notNull(),
    pngSha256: text("png_sha256").notNull(),
    path: text("path").notNull(),
    source: text("source", { enum: ["mock", "accepted"] }).notNull(),
    releaseVersion: text("release_version").notNull(),
    mockSha256: text("mock_sha256").notNull(),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    note: text("note"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "visual_references_source_check",
      sql`${table.source} in ('mock', 'accepted')`,
    ),
    unique("visual_references_project_id_screen_name_unique").on(
      table.projectId,
      table.screenName,
    ),
  ],
);

export const visualRuns = sqliteTable(
  "visual_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => uatSessions.id, {
      onDelete: "set null",
    }),
    releaseVersion: text("release_version").notNull(),
    headSha: text("head_sha").notNull(),
    mockSha256: text("mock_sha256").notNull(),
    screenSource: text("screen_source", { enum: ["markers", "list", "none"] })
      .notNull()
      .default("none"),
    status: text("status", { enum: ["running", "done", "error"] }).notNull(),
    error: text("error"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    finishedAt: text("finished_at"),
  },
  (table) => [
    check(
      "visual_runs_status_check",
      sql`${table.status} in ('running', 'done', 'error')`,
    ),
    check(
      "visual_runs_screen_source_check",
      sql`${table.screenSource} in ('markers', 'list', 'none')`,
    ),
    uniqueIndex("visual_runs_running_project_unique")
      .on(table.projectId)
      .where(sql`${table.status} = 'running'`),
  ],
);

export type ChangeRequestImpactTask = {
  code: string;
  status: string;
};

export type ChangeRequestImpact = {
  specSections: string[];
  tasks: ChangeRequestImpactTask[];
  mockScreens: string[];
  shippedVersions: string[];
  estimatedNewTasks: number;
  summary: string;
};

export const changeRequests = sqliteTable(
  "change_requests",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    what: text("what").notNull(),
    why: text("why").notNull().default(""),
    askedBy: text("asked_by").notNull(),
    source: text("source", {
      enum: ["chat", "changes", "uat", "gate-finding"],
    }).notNull(),
    releaseVersion: text("release_version"),
    gateFindingId: integer("gate_finding_id").references((): AnySQLiteColumn => gateFindings.id, {
      onDelete: "set null",
    }),
    status: text("status", {
      enum: ["new", "next", "rejected", "accepted-current", "applied"],
    })
      .notNull()
      .default("new"),
    decision: text("decision", {
      enum: ["next", "reject", "into-current"],
    }),
    reason: text("reason"),
    decidedAt: text("decided_at"),
    clientApprovedBy: text("client_approved_by"),
    clientApprovedAt: text("client_approved_at"),
    impact: text("impact", { mode: "json" }).$type<ChangeRequestImpact | null>(),
    impactStatus: text("impact_status", {
      enum: ["none", "running", "done", "error"],
    })
      .notNull()
      .default("none"),
    impactError: text("impact_error"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "change_requests_source_check",
      sql`${table.source} in ('chat', 'changes', 'uat', 'gate-finding')`,
    ),
    check(
      "change_requests_status_check",
      sql`${table.status} in ('new', 'next', 'rejected', 'accepted-current', 'applied')`,
    ),
    check(
      "change_requests_decision_check",
      sql`${table.decision} is null or ${table.decision} in ('next', 'reject', 'into-current')`,
    ),
    check(
      "change_requests_impact_status_check",
      sql`${table.impactStatus} in ('none', 'running', 'done', 'error')`,
    ),
    unique("change_requests_project_id_number_unique").on(table.projectId, table.number),
    uniqueIndex("change_requests_running_impact_project_unique")
      .on(table.projectId)
      .where(sql`${table.impactStatus} = 'running'`),
  ],
);

export const visualResults = sqliteTable(
  "visual_results",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => visualRuns.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    screenName: text("screen_name").notNull(),
    appPath: text("app_path").notNull(),
    status: text("status", { enum: ["same", "different", "error"] }).notNull(),
    diffRatio: real("diff_ratio"),
    referencePath: text("reference_path"),
    currentPath: text("current_path"),
    diffPath: text("diff_path"),
    currentSha256: text("current_sha256"),
    error: text("error"),
    decision: text("decision", { enum: ["accepted", "rejected"] }),
    decisionNote: text("decision_note"),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    fixTaskId: integer("fix_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    findingId: integer("finding_id").references(() => gateFindings.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "visual_results_status_check",
      sql`${table.status} in ('same', 'different', 'error')`,
    ),
    check(
      "visual_results_decision_check",
      sql`${table.decision} is null or ${table.decision} in ('accepted', 'rejected')`,
    ),
    unique("visual_results_run_id_screen_name_unique").on(
      table.runId,
      table.screenName,
    ),
  ],
);

export const RELEASE_STATUSES = [
  "accepted",
  "shipping",
  "shipped",
  "push-failed",
  "handed-off",
] as const;

export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const releases = sqliteTable(
  "releases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    milestoneCode: text("milestone_code"),
    status: text("status", {
      enum: ["accepted", "shipping", "shipped", "push-failed", "handed-off"],
    }).notNull(),
    acceptedAt: text("accepted_at").notNull(),
    acceptedHeadSha: text("accepted_head_sha").notNull(),
    mergeSha: text("merge_sha"),
    tagName: text("tag_name"),
    pushTargetUrl: text("push_target_url"),
    remoteOutput: text("remote_output"),
    mergeRequestUrl: text("merge_request_url"),
    error: text("error"),
    shippedAt: text("shipped_at"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "releases_status_check",
      sql`${table.status} in ('accepted', 'shipping', 'shipped', 'push-failed', 'handed-off')`,
    ),
    unique("releases_project_id_version_unique").on(table.projectId, table.version),
    uniqueIndex("releases_shipping_project_unique")
      .on(table.projectId)
      .where(sql`${table.status} = 'shipping'`),
  ],
);

export const SECTEST_AREAS = [
  "auth-sessions",
  "csrf-origin-ws",
  "injection-traversal",
  "secrets-exposure",
  "dependencies",
  "profile-bypass",
] as const;

export type SectestArea = (typeof SECTEST_AREAS)[number];

export type SectestChecklistItem = {
  area: SectestArea;
  items: string[];
};

export type SectestProofMatcher = {
  status: number;
  headerName?: string;
  headerRegex?: string;
  bodyRegex?: string;
};

export type SectestProofRequest = {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
};

export type SectestProof = {
  exchangeIds: number[];
  requests: SectestProofRequest[];
  matcher: SectestProofMatcher;
};

export type SectestBudgets = {
  maxRequests: number;
  maxSeconds: number;
  maxBytes: number;
};

export const sectestRuns = sqliteTable(
  "sectest_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    headSha: text("head_sha").notNull(),
    status: text("status", {
      enum: ["starting", "running", "done", "stopped", "error"],
    }).notNull(),
    instancePort: integer("instance_port"),
    proxyPort: integer("proxy_port"),
    budgets: text("budgets", { mode: "json" }).$type<SectestBudgets>().notNull(),
    providers: text("providers", { mode: "json" }).$type<string[]>(),
    plannerChecklist: text("planner_checklist", { mode: "json" }).$type<SectestChecklistItem[]>(),
    requestsCount: integer("requests_count").notNull().default(0),
    bytesCount: integer("bytes_count").notNull().default(0),
    error: text("error"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
    endedAt: text("ended_at"),
  },
  (table) => [
    check(
      "sectest_runs_status_check",
      sql`${table.status} in ('starting', 'running', 'done', 'stopped', 'error')`,
    ),
    uniqueIndex("sectest_runs_active_project_unique")
      .on(table.projectId)
      .where(sql`${table.status} in ('starting', 'running')`),
  ],
);

export const sectestExchanges = sqliteTable(
  "sectest_exchanges",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => sectestRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    requestHeaders: text("request_headers", { mode: "json" }).$type<Record<string, string>>(),
    requestBody: text("request_body"),
    status: integer("status"),
    responseHeaders: text("response_headers", { mode: "json" }).$type<Record<string, string>>(),
    responseBody: text("response_body"),
    refusedReason: text("refused_reason"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    unique("sectest_exchanges_run_id_seq_unique").on(table.runId, table.seq),
  ],
);

export const sectestFindings = sqliteTable(
  "sectest_findings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => sectestRuns.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    releaseVersion: text("release_version").notNull(),
    area: text("area", {
      enum: [
        "auth-sessions",
        "csrf-origin-ws",
        "injection-traversal",
        "secrets-exposure",
        "dependencies",
        "profile-bypass",
      ],
    }).notNull(),
    severity: text("severity", {
      enum: ["critical", "high", "medium", "low"],
    }).notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    foundByProvider: text("found_by_provider").notNull(),
    retestedByProvider: text("retested_by_provider"),
    retestNotes: text("retest_notes"),
    status: text("status", {
      enum: ["reproduced", "confirmed", "plausible"],
    }).notNull(),
    proof: text("proof", { mode: "json" }).$type<SectestProof>().notNull(),
    proofReplayable: integer("proof_replayable", { mode: "boolean" })
      .notNull()
      .default(false),
    replayedAt: text("replayed_at").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP)`),
  },
  (table) => [
    check(
      "sectest_findings_severity_check",
      sql`${table.severity} in ('critical', 'high', 'medium', 'low')`,
    ),
    check(
      "sectest_findings_status_check",
      sql`${table.status} in ('reproduced', 'confirmed', 'plausible')`,
    ),
  ],
);

export const providerQuota = sqliteTable("provider_quota", {
  providerName: text("provider_name").primaryKey(),
  claudeFiveHourUtil: real("claude_five_hour_util"),
  claudeFiveHourResetsAt: integer("claude_five_hour_resets_at"),
  claudeFiveHourStatus: text("claude_five_hour_status"),
  claudeSevenDayUtil: real("claude_seven_day_util"),
  claudeSevenDayResetsAt: integer("claude_seven_day_resets_at"),
  claudeSevenDayStatus: text("claude_seven_day_status"),
  claudeOverageStatus: text("claude_overage_status"),
  claudeReadAt: text("claude_read_at"),
  claudeWeeklyCapPct: integer("claude_weekly_cap_pct"),
  agManualPct: integer("ag_manual_pct"),
  agUsedUp: integer("ag_used_up", { mode: "boolean" }).notNull().default(false),
  agUpdatedAt: text("ag_updated_at"),
  lastWarnedKey: text("last_warned_key"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP)`),
});




