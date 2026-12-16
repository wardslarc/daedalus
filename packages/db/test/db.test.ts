import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import {
  openDb,
  projects,
  providers,
  tasks,
  runs,
  reviews,
  usage,
  inbox,
  docNodes,
  docLinks,
  shapingState,
  providerQuota,
} from "../src/index.js";

describe("@daedalus/db", () => {
  it("migrations apply cleanly from empty database", () => {
    const db = openDb(":memory:");
    expect(db).toBeDefined();

    // Verify all 10 application tables exist in sqlite_master
    const tables = db.$client
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name",
      )
      .all() as { name: string }[];

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toEqual([
      "approved_mocks",
      "change_requests",
      "doc_links",
      "doc_nodes",
      "gate_findings",
      "gate_runs",
      "inbox",
      "projects",
      "provider_quota",
      "providers",
      "releases",
      "review_acks",
      "reviews",
      "runs",
      "sectest_exchanges",
      "sectest_findings",
      "sectest_runs",
      "security_tests",
      "shaping_state",
      "ship_checklist_ticks",
      "tasks",
      "uat_app_config",
      "uat_items",
      "uat_marks",
      "uat_replay_results",
      "uat_replay_runs",
      "uat_scripts",
      "uat_sessions",
      "usage",
      "visual_references",
      "visual_results",
      "visual_runs",
      "visual_screen_lists",
    ]);
  });

  it("performs insert and select for each of the tables", () => {
    const db = openDb(":memory:");

    // 1. projects
    const [project] = db
      .insert(projects)
      .values({
        name: "Daedalus",
        localPath: "/home/user/daedalus",
        profile: "personal",
        gitHost: "github",
        gitRemote: "git@github.com:user/daedalus.git",
        defaultBranch: "main",
        geminiAllowed: true,
      })
      .returning()
      .all();
    expect(project).toBeDefined();
    expect(project?.id).toBe(1);
    expect(project?.name).toBe("Daedalus");
    expect(project?.geminiAllowed).toBe(true);

    const fetchedProject = db
      .select()
      .from(projects)
      .where(eq(projects.id, project!.id))
      .get();
    expect(fetchedProject).toEqual(project);

    // 2. providers
    const [provider] = db
      .insert(providers)
      .values({
        name: "claude-code",
        kind: "acp",
        launchCommand: "claude-code-acp",
        roles: ["implement", "review"],
        allowedProfiles: ["work", "personal"],
        enabled: true,
      })
      .returning()
      .all();
    expect(provider).toBeDefined();
    expect(provider?.name).toBe("claude-code");
    expect(provider?.roles).toEqual(["implement", "review"]);
    expect(provider?.allowedProfiles).toEqual(["work", "personal"]);

    const fetchedProvider = db
      .select()
      .from(providers)
      .where(eq(providers.id, provider!.id))
      .get();
    expect(fetchedProvider).toEqual(provider);

    // 3. tasks
    const [task] = db
      .insert(tasks)
      .values({
        projectId: project!.id,
        code: "T1.2",
        title: "SQLite + migrations",
        tag: "[gemini]",
        checkCommand: "pnpm --filter @daedalus/db test",
        status: "queued",
        linkedSpecSections: ["[[SPEC#Projects hub]]"],
        attempts: 1,
        branch: "daedalus/T1.2",
      })
      .returning()
      .all();
    expect(task).toBeDefined();
    expect(task?.code).toBe("T1.2");
    expect(task?.linkedSpecSections).toEqual(["[[SPEC#Projects hub]]"]);

    const fetchedTask = db
      .select()
      .from(tasks)
      .where(eq(tasks.id, task!.id))
      .get();
    expect(fetchedTask).toEqual(task);

    // 4. runs
    const [run] = db
      .insert(runs)
      .values({
        taskId: task!.id,
        providerId: provider!.id,
        role: "implement",
        start: "2026-11-20T15:00:00Z",
        end: "2026-11-20T15:05:00Z",
        exitStatus: 0,
        logPath: "/logs/run-1.log",
        usageEstimate: { promptTokens: 1200, completionTokens: 400 },
      })
      .returning()
      .all();
    expect(run).toBeDefined();
    expect(run?.role).toBe("implement");
    expect(run?.exitStatus).toBe(0);
    expect(run?.usageEstimate).toEqual({
      promptTokens: 1200,
      completionTokens: 400,
    });

    const fetchedRun = db
      .select()
      .from(runs)
      .where(eq(runs.id, run!.id))
      .get();
    expect(fetchedRun).toEqual(run);

    // 5. reviews
    const [review] = db
      .insert(reviews)
      .values({
        taskId: task!.id,
        reviewer: "claude",
        findings: "Code looks solid, all tests passing.",
        claudeTriage: "approved",
        ownerDecision: "merged",
      })
      .returning()
      .all();
    expect(review).toBeDefined();
    expect(review?.findings).toBe("Code looks solid, all tests passing.");

    const fetchedReview = db
      .select()
      .from(reviews)
      .where(eq(reviews.id, review!.id))
      .get();
    expect(fetchedReview).toEqual(review);

    // 6. usage
    const [usageRecord] = db
      .insert(usage)
      .values({
        providerId: provider!.id,
        week: "2026-W47",
        amountUsed: 15000,
        limit: 50000,
      })
      .returning()
      .all();
    expect(usageRecord).toBeDefined();
    expect(usageRecord?.amountUsed).toBe(15000);

    const fetchedUsage = db
      .select()
      .from(usage)
      .where(eq(usage.id, usageRecord!.id))
      .get();
    expect(fetchedUsage).toEqual(usageRecord);

    // 7. inbox
    const [inboxItem] = db
      .insert(inbox)
      .values({
        projectId: project!.id,
        kind: "approval",
        link: "/projects/1/tasks/1",
        read: false,
      })
      .returning()
      .all();
    expect(inboxItem).toBeDefined();
    expect(inboxItem?.kind).toBe("approval");
    expect(inboxItem?.read).toBe(false);

    const fetchedInbox = db
      .select()
      .from(inbox)
      .where(eq(inbox.id, inboxItem!.id))
      .get();
    expect(fetchedInbox).toEqual(inboxItem);

    // 8. doc_nodes
    const [docNode] = db
      .insert(docNodes)
      .values({
        projectId: project!.id,
        path: "docs/SPEC.md",
        heading: "Projects hub",
        slug: "projects-hub",
        content: "## Projects hub\nDetails...",
      })
      .returning()
      .all();
    expect(docNode).toBeDefined();
    expect(docNode?.slug).toBe("projects-hub");

    const fetchedDocNode = db
      .select()
      .from(docNodes)
      .where(eq(docNodes.id, docNode!.id))
      .get();
    expect(fetchedDocNode).toEqual(docNode);

    // 9. doc_links
    const [targetNode] = db
      .insert(docNodes)
      .values({
        projectId: project!.id,
        path: "docs/PLAN.md",
        heading: "T1.2",
        slug: "t1-2",
        content: "Task T1.2 details",
      })
      .returning()
      .all();

    const [docLink] = db
      .insert(docLinks)
      .values({
        sourceNodeId: docNode!.id,
        targetNodeId: targetNode!.id,
        rawTarget: "[[PLAN#T1.2]]",
        isEmbed: false,
      })
      .returning()
      .all();
    expect(docLink).toBeDefined();
    expect(docLink?.rawTarget).toBe("[[PLAN#T1.2]]");

    const fetchedDocLink = db
      .select()
      .from(docLinks)
      .where(eq(docLinks.id, docLink!.id))
      .get();
    expect(fetchedDocLink).toEqual(docLink);

    // 10. shaping_state
    const [shaping] = db
      .insert(shapingState)
      .values({
        projectId: project!.id,
        intakeCompletedAt: "2026-11-23T10:00:00.000Z",
        specApprovedAt: "2026-11-23T11:00:00.000Z",
        mockArtifactUrl: "https://mock.com",
        mockApprovedBy: "Alice",
        mockApprovedAt: "2026-11-23T12:00:00.000Z",
        planApprovedAt: "2026-11-23T13:00:00.000Z",
        activeMilestoneVersion: "v1.0",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneStartedAt: "2026-11-23T14:00:00.000Z",
        activeMilestoneFrozen: true,
      })
      .returning()
      .all();
    expect(shaping).toBeDefined();
    expect(shaping?.activeMilestoneFrozen).toBe(true);

    const fetchedShaping = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, project!.id))
      .get();
    expect(fetchedShaping).toEqual(shaping);
  });

  it("enforces foreign keys on insertion", () => {
    const db = openDb(":memory:");

    // Inserting task with non-existent projectId fails
    expect(() => {
      db.insert(tasks)
        .values({
          projectId: 999999,
          code: "T99",
          title: "Non-existent project task",
        })
        .run();
    }).toThrowError(/FOREIGN KEY/i);

    // Inserting run with non-existent taskId fails
    const [provider] = db
      .insert(providers)
      .values({
        name: "test-provider",
        kind: "cli",
        launchCommand: "cmd",
        roles: ["implement"],
        allowedProfiles: ["default"],
      })
      .returning()
      .all();

    expect(() => {
      db.insert(runs)
        .values({
          taskId: 999999,
          providerId: provider!.id,
          role: "implement",
        })
        .run();
    }).toThrowError(/FOREIGN KEY/i);
  });

  it("enforces foreign key cascade and restrict behaviors as designed", () => {
    const db = openDb(":memory:");

    // Create a project hierarchy
    const [project] = db
      .insert(projects)
      .values({
        name: "Cascade Project",
        localPath: "/path",
        profile: "personal",
      })
      .returning()
      .all();

    const [provider] = db
      .insert(providers)
      .values({
        name: "agy",
        kind: "cli",
        launchCommand: "agy",
        roles: ["implement"],
        allowedProfiles: ["work"],
      })
      .returning()
      .all();

    const [task] = db
      .insert(tasks)
      .values({
        projectId: project!.id,
        code: "T1",
        title: "Test Task",
      })
      .returning()
      .all();

    db.insert(runs)
      .values({
        taskId: task!.id,
        providerId: provider!.id,
        role: "implement",
      })
      .run();

    db.insert(reviews)
      .values({
        taskId: task!.id,
        reviewer: "claude",
        findings: "approved",
      })
      .run();

    db.insert(inbox)
      .values({
        projectId: project!.id,
        kind: "quota",
        link: "/quota",
      })
      .run();

    const [docNode] = db
      .insert(docNodes)
      .values({
        projectId: project!.id,
        path: "docs/A.md",
      })
      .returning()
      .all();

    const [targetDocNode] = db
      .insert(docNodes)
      .values({
        projectId: project!.id,
        path: "docs/B.md",
      })
      .returning()
      .all();

    const [link] = db
      .insert(docLinks)
      .values({
        sourceNodeId: docNode!.id,
        targetNodeId: targetDocNode!.id,
        rawTarget: "[[B]]",
      })
      .returning()
      .all();

    db.insert(usage)
      .values({
        providerId: provider!.id,
        week: "2026-W47",
        amountUsed: 100,
      })
      .run();

    // 1. RESTRICT check: Deleting provider while runs exist should throw RESTRICT violation
    expect(() => {
      db.delete(providers).where(eq(providers.id, provider!.id)).run();
    }).toThrowError(/FOREIGN KEY/i);

    // 2. SET NULL check on doc_links target_node_id: Deleting targetDocNode sets targetNodeId to NULL
    db.delete(docNodes).where(eq(docNodes.id, targetDocNode!.id)).run();
    const updatedLink = db
      .select()
      .from(docLinks)
      .where(eq(docLinks.id, link!.id))
      .get();
    expect(updatedLink).toBeDefined();
    expect(updatedLink?.targetNodeId).toBeNull();

    // 3. CASCADE check on projects: Deleting project should cascade delete tasks, runs, reviews, inbox, doc_nodes, doc_links
    db.delete(projects).where(eq(projects.id, project!.id)).run();

    const remainingTasks = db.select().from(tasks).all();
    const remainingRuns = db.select().from(runs).all();
    const remainingReviews = db.select().from(reviews).all();
    const remainingInbox = db.select().from(inbox).all();
    const remainingDocNodes = db.select().from(docNodes).all();
    const remainingDocLinks = db.select().from(docLinks).all();

    expect(remainingTasks).toHaveLength(0);
    expect(remainingRuns).toHaveLength(0);
    expect(remainingReviews).toHaveLength(0);
    expect(remainingInbox).toHaveLength(0);
    expect(remainingDocNodes).toHaveLength(0);
    expect(remainingDocLinks).toHaveLength(0);

    // 4. CASCADE check on providers: Now that runs are gone (via task cascade), deleting provider succeeds and cascades to usage
    const providerUsageBefore = db.select().from(usage).all();
    expect(providerUsageBefore).toHaveLength(1);

    db.delete(providers).where(eq(providers.id, provider!.id)).run();

    const remainingProviders = db.select().from(providers).all();
    const remainingUsage = db.select().from(usage).all();
    expect(remainingProviders).toHaveLength(0);
    expect(remainingUsage).toHaveLength(0);
  });

  it("requires projects.profile to be work, client or personal (no default)", () => {
    const db = openDb(":memory:");
    const insert = db.$client.prepare("INSERT INTO projects (name, local_path, profile) VALUES (?, ?, ?)");
    for (const p of ["work", "client", "personal"]) {
      expect(() => insert.run(`p-${p}`, `/tmp/p-${p}`, p)).not.toThrow();
    }
    expect(() => insert.run("bad", "/tmp/bad", "default")).toThrowError(/CHECK constraint failed/i);
    expect(() => insert.run("bad2", "/tmp/bad2", "Work")).toThrowError(/CHECK constraint failed/i);
    expect(() =>
      db.$client.prepare("INSERT INTO projects (name, local_path) VALUES (?, ?)").run("none", "/tmp/none"),
    ).toThrowError(/NOT NULL constraint failed/i);
  });

  it("migrating an existing DB to the profile CHECK keeps projects and their tasks", () => {
    // Build a migrations folder holding only 0000, as an existing install would have had.
    const src = fileURLToPath(new URL("../migrations", import.meta.url));
    const old = mkdtempSync(join(tmpdir(), "dae-mig-"));
    cpSync(src, old, { recursive: true });
    const journalPath = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((e) => e.idx === 0);
    writeFileSync(journalPath, JSON.stringify(journal));

    const file = join(mkdtempSync(join(tmpdir(), "dae-db-")), "d.db");
    const before = openDb(file, { migrationsFolder: old });
    before.$client.prepare("INSERT INTO projects (name, local_path, profile) VALUES ('Kept', '/tmp/kept', 'personal')").run();
    before.$client.prepare("INSERT INTO tasks (project_id, code, title) VALUES (1, 'T1', 'Survives')").run();
    before.$client.close();

    const after = openDb(file);
    expect(after.$client.prepare("SELECT name FROM projects").all()).toEqual([{ name: "Kept" }]);
    expect(after.$client.prepare("SELECT title FROM tasks").all()).toEqual([{ title: "Survives" }]);
    expect(after.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    after.$client.close();
  });

  it("migration 0002 applies on a database that already has project rows and keeps them with origin 'imported'", () => {
    // Build a migrations folder holding only 0000 and 0001, as an existing install would have had.
    const src = fileURLToPath(new URL("../migrations", import.meta.url));
    const old = mkdtempSync(join(tmpdir(), "dae-mig-0002-"));
    cpSync(src, old, { recursive: true });
    const journalPath = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((e) => e.idx <= 1);
    writeFileSync(journalPath, JSON.stringify(journal));

    const file = join(mkdtempSync(join(tmpdir(), "dae-db-")), "d.db");
    const before = openDb(file, { migrationsFolder: old });
    before.$client
      .prepare(
        "INSERT INTO projects (name, local_path, profile, default_branch, gemini_allowed) VALUES ('Kept 0002', '/tmp/kept0002', 'work', 'main', 0)",
      )
      .run();
    before.$client.close();

    const after = openDb(file);
    const row = after.$client.prepare("SELECT name, origin FROM projects WHERE name = 'Kept 0002'").get() as {
      name: string;
      origin: string;
    };
    expect(row).toEqual({ name: "Kept 0002", origin: "imported" });
    expect(after.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    after.$client.close();
  });

  it("defaults projects.gemini_allowed to false when omitted", () => {
    const db = openDb(":memory:");
    const [project] = db
      .insert(projects)
      .values({
        name: "Untrusted Project",
        localPath: "/tmp/untrusted",
        profile: "personal",
      })
      .returning()
      .all();

    expect(project).toBeDefined();
    expect(project?.geminiAllowed).toBe(false);

    const fetched = db
      .select()
      .from(projects)
      .where(eq(projects.id, project!.id))
      .get();
    expect(fetched?.geminiAllowed).toBe(false);
  });

  it("enforces DB-level CHECK constraints on enums via raw SQL inserts", () => {
    const db = openDb(":memory:");

    const [project] = db
      .insert(projects)
      .values({
        name: "Test Project",
        localPath: "/tmp/project",
        profile: "personal",
      })
      .returning()
      .all();

    const [provider] = db
      .insert(providers)
      .values({
        name: "test-provider",
        kind: "acp",
        launchCommand: "cmd",
        roles: ["implement"],
        allowedProfiles: ["default"],
      })
      .returning()
      .all();

    const [task] = db
      .insert(tasks)
      .values({
        projectId: project!.id,
        code: "T1",
        title: "Test Task",
      })
      .returning()
      .all();

    // 1. providers.kind CHECK ('acp', 'cli')
    expect(() => {
      db.$client
        .prepare(
          "INSERT INTO providers (name, kind, launch_command, roles, allowed_profiles) VALUES (?, ?, ?, ?, ?)",
        )
        .run("invalid-provider", "invalid_kind", "cmd", "[]", "[]");
    }).toThrowError(/CHECK constraint failed/i);

    // 2. runs.role CHECK ('implement', 'review', 'chat')
    expect(() => {
      db.$client
        .prepare(
          "INSERT INTO runs (task_id, provider_id, role) VALUES (?, ?, ?)",
        )
        .run(task!.id, provider!.id, "invalid_role");
    }).toThrowError(/CHECK constraint failed/i);

    // 3. inbox.kind CHECK ('review', 'approval', 'failed_check', 'quota')
    // specifically test that the old "failed check" with space is rejected
    expect(() => {
      db.$client
        .prepare(
          "INSERT INTO inbox (project_id, kind, link) VALUES (?, ?, ?)",
        )
        .run(project!.id, "failed check", "/link");
    }).toThrowError(/CHECK constraint failed/i);

    // Also test arbitrary invalid kind
    expect(() => {
      db.$client
        .prepare(
          "INSERT INTO inbox (project_id, kind, link) VALUES (?, ?, ?)",
        )
        .run(project!.id, "unknown_kind", "/link");
    }).toThrowError(/CHECK constraint failed/i);
  });

  it("enforces unique constraints on projects(local_path), tasks(project_id, code), and usage(provider_id, week)", () => {
    const db = openDb(":memory:");

    const [project1] = db
      .insert(projects)
      .values({
        name: "Project 1",
        localPath: "/unique/path",
        profile: "personal",
      })
      .returning()
      .all();

    // 1. projects (local_path) uniqueness
    expect(() => {
      db.insert(projects)
        .values({
          name: "Project 2",
          localPath: "/unique/path",
          profile: "personal",
        })
        .run();
    }).toThrowError(/UNIQUE constraint failed/i);

    // 2. tasks (project_id, code) uniqueness
    db.insert(tasks)
      .values({
        projectId: project1!.id,
        code: "T1",
        title: "Task 1",
      })
      .run();

    expect(() => {
      db.insert(tasks)
        .values({
          projectId: project1!.id,
          code: "T1",
          title: "Duplicate Code Task",
        })
        .run();
    }).toThrowError(/UNIQUE constraint failed/i);

    // Different project with same code should succeed
    const [project2] = db
      .insert(projects)
      .values({
        name: "Project 2",
        localPath: "/other/path",
        profile: "personal",
      })
      .returning()
      .all();

    expect(() => {
      db.insert(tasks)
        .values({
          projectId: project2!.id,
          code: "T1",
          title: "Same Code Different Project",
        })
        .run();
    }).not.toThrow();

    // 3. usage (provider_id, week) uniqueness
    const [provider] = db
      .insert(providers)
      .values({
        name: "usage-provider",
        kind: "cli",
        launchCommand: "cmd",
        roles: ["implement"],
        allowedProfiles: ["default"],
      })
      .returning()
      .all();

    db.insert(usage)
      .values({
        providerId: provider!.id,
        week: "2026-W47",
        amountUsed: 10,
      })
      .run();

    expect(() => {
      db.insert(usage)
        .values({
          providerId: provider!.id,
          week: "2026-W47",
          amountUsed: 20,
        })
        .run();
    }).toThrowError(/UNIQUE constraint failed/i);
  });

  it("migration 0019 makes runs.provider_id nullable without cascade-deleting rows that reference runs", () => {
    const src = fileURLToPath(new URL("../migrations", import.meta.url));
    const old = mkdtempSync(join(tmpdir(), "dae-mig-0019-"));
    cpSync(src, old, { recursive: true });
    const journalPath = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((e) => e.idx <= 18);
    writeFileSync(journalPath, JSON.stringify(journal));

    const file = join(mkdtempSync(join(tmpdir(), "dae-db-")), "d.db");
    const before = openDb(file, { migrationsFolder: old });
    const [proj] = before
      .insert(projects)
      .values({ name: "Mig19", localPath: "/tmp/mig19", profile: "personal" })
      .returning()
      .all();
    const [prov] = before
      .insert(providers)
      .values({
        name: "claude",
        kind: "acp",
        launchCommand: "claude",
        roles: ["implement"],
        allowedProfiles: ["personal"],
      })
      .returning()
      .all();
    const task = before.$client
      .prepare("INSERT INTO tasks (project_id, code, title, tag) VALUES (?, 'T1', 'Owner Mig', 'you') RETURNING id")
      .get(proj!.id) as { id: number };
    const [existingRun] = before
      .insert(runs)
      .values({
        taskId: task!.id,
        providerId: prov!.id,
        role: "implement",
        start: "2026-01-01T00:00:00Z",
        end: "2026-01-01T00:01:00Z",
        exitStatus: 0,
        checkExitCode: 0,
        checkOutput: "passed",
      })
      .returning()
      .all();
    before.$client
      .prepare("CREATE TABLE run_refs (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE)")
      .run();
    before.$client.prepare("INSERT INTO run_refs (id, run_id) VALUES (1, ?)").run(existingRun!.id);
    before.$client.close();

    const after = openDb(file);
    const keptRuns = after.select().from(runs).all();
    expect(keptRuns).toHaveLength(1);
    expect(keptRuns[0]?.id).toBe(existingRun!.id);
    expect(keptRuns[0]?.providerId).toBe(prov!.id);
    expect(keptRuns[0]?.checkOutput).toBe("passed");

    const refRow = after.$client.prepare("SELECT id, run_id FROM run_refs WHERE id = 1").get() as
      | { id: number; run_id: number }
      | undefined;
    expect(refRow).toEqual({ id: 1, run_id: existingRun!.id });
    expect(after.$client.pragma("foreign_keys", { simple: true })).toBe(1);

    const [ownerRun] = after
      .insert(runs)
      .values({
        taskId: task!.id,
        providerId: null,
        role: "implement",
        start: "2026-01-02T00:00:00Z",
        end: "2026-01-02T00:01:00Z",
        exitStatus: 0,
      })
      .returning()
      .all();
    expect(ownerRun?.providerId).toBeNull();
    after.$client.close();
  });
});

describe("openDb transactions", () => {
  function withFileDb(fn: (db: ReturnType<typeof openDb>, other: Database.Database) => void) {
    const dir = mkdtempSync(join(tmpdir(), "dae-tx-"));
    const file = join(dir, "d.db");
    const db = openDb(file);
    const other = new Database(file, { timeout: 0 });
    try {
      fn(db, other);
    } finally {
      other.close();
      db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("defaults db.transaction() to immediate so concurrent writes are busy and ours commits", () => {
    withFileDb((db, other) => {
      let busyErr: unknown;
      const [inserted] = db.transaction((tx) => {
        expect(tx.select().from(projects).all()).toEqual([]);

        try {
          other
            .prepare("INSERT INTO projects (name, local_path, profile) VALUES (?, ?, ?)")
            .run("From other", "/tmp/from-other", "personal");
        } catch (err) {
          busyErr = err;
        }

        return tx
          .insert(projects)
          .values({ name: "From tx", localPath: "/tmp/from-tx", profile: "personal" })
          .returning()
          .all();
      });

      expect(busyErr).toBeInstanceOf(Database.SqliteError);
      expect((busyErr as { code?: string }).code).toBe("SQLITE_BUSY");
      expect(inserted?.name).toBe("From tx");
      expect(db.select().from(projects).all().map((p) => p.name)).toEqual(["From tx"]);
      expect(other.prepare("SELECT name FROM projects").all()).toEqual([{ name: "From tx" }]);
    });
  });

  it("rolls back a throwing transaction", () => {
    withFileDb((db) => {
      expect(() => {
        db.transaction((tx) => {
          tx.insert(projects)
            .values({ name: "Rolled back", localPath: "/tmp/rolled-back", profile: "personal" })
            .run();
          throw new Error("boom");
        });
      }).toThrowError("boom");

      expect(db.select().from(projects).all()).toEqual([]);
    });
  });

  it("rolls back only a caught nested tx.transaction() savepoint", () => {
    withFileDb((db) => {
      let innerErr: unknown;
      db.transaction((tx) => {
        tx.insert(projects)
          .values({ name: "Outer", localPath: "/tmp/outer", profile: "personal" })
          .run();

        try {
          tx.transaction((nestedTx) => {
            nestedTx
              .insert(projects)
              .values({ name: "Inner", localPath: "/tmp/inner", profile: "personal" })
              .run();
            throw new Error("inner boom");
          });
        } catch (err) {
          innerErr = err;
        }
      });

      expect(innerErr).toBeInstanceOf(Error);
      expect((innerErr as Error).message).toBe("inner boom");
      expect(db.select().from(projects).all().map((p) => p.name)).toEqual(["Outer"]);
    });
  });

  it("respects an explicit { behavior: 'deferred' } config", () => {
    withFileDb((db, other) => {
      let txErr: unknown;
      try {
        db.transaction(
          (tx) => {
            expect(tx.select().from(projects).all()).toEqual([]);

            other
              .prepare("INSERT INTO projects (name, local_path, profile) VALUES (?, ?, ?)")
              .run("From other", "/tmp/from-other", "personal");

            tx.insert(projects)
              .values({ name: "From deferred", localPath: "/tmp/from-deferred", profile: "personal" })
              .run();
          },
          { behavior: "deferred" },
        );
      } catch (err) {
        txErr = err;
      }

      expect(txErr).toBeInstanceOf(Database.SqliteError);
      expect((txErr as { code?: string }).code).toBe("SQLITE_BUSY_SNAPSHOT");
      expect(db.select().from(projects).all().map((p) => p.name)).toEqual(["From other"]);
    });
  });

  it("includes last_warned_key on provider_quota and matches 0020_snapshot.json", () => {
    const db = openDb(":memory:");
    db.insert(providerQuota)
      .values({
        providerName: "claude",
        lastWarnedKey: "warning:100:200",
      })
      .run();
    const row = db
      .select()
      .from(providerQuota)
      .where(eq(providerQuota.providerName, "claude"))
      .get();
    expect(row?.lastWarnedKey).toBe("warning:100:200");

    const metaDir = join(fileURLToPath(new URL("..", import.meta.url)), "migrations", "meta");
    const snap19 = JSON.parse(readFileSync(join(metaDir, "0019_snapshot.json"), "utf8")) as {
      id: string;
      tables: Record<string, unknown>;
    };
    const snap20 = JSON.parse(readFileSync(join(metaDir, "0020_snapshot.json"), "utf8")) as {
      id: string;
      prevId: string;
      tables: Record<string, { columns: Record<string, unknown> }>;
    };
    expect(snap20.prevId).toBe(snap19.id);
    expect(snap20.id).not.toBe(snap19.id);
    const providerQuotaTable = snap20.tables.provider_quota;
    expect(providerQuotaTable).toBeDefined();
    if (!providerQuotaTable) {
      throw new Error("Expected provider_quota table in 0020_snapshot.json");
    }
    expect(Object.keys(providerQuotaTable.columns)).toContain("last_warned_key");
    for (const table of Object.keys(snap19.tables)) {
      expect(snap20.tables[table]).toEqual(snap19.tables[table]);
    }
  });
});
