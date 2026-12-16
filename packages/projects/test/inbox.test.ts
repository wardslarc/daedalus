import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inbox, openDb, projects, providerQuota, type DaedalusDb } from "@daedalus/db";
import {
  ensureQuotaInboxItem,
  InboxError,
  listInboxItems,
  markAllInboxRead,
  markInboxItemRead,
  quotaWarnKey,
  sanitizeInboxLink,
} from "../src/inbox.js";

describe("inbox store (T8.2)", () => {
  let dbDir: string;
  let db: DaedalusDb;
  let projectId: number;

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), "daedalus-inbox-db-"));
    db = openDb(join(dbDir, "test.db"));
    const [proj] = db
      .insert(projects)
      .values({
        name: "Inbox Project",
        localPath: dbDir,
        profile: "personal",
      })
      .returning()
      .all();
    projectId = proj!.id;
  });

  afterEach(() => {
    rmSync(dbDir, { recursive: true, force: true });
  });

  it("sanitizeInboxLink rejects external, protocol-relative, backslash, and control-char URLs", () => {
    expect(sanitizeInboxLink("/projects/1/pipeline#T1.1")).toBe("/projects/1/pipeline#T1.1");
    expect(sanitizeInboxLink("https://evil.example")).toBe("/projects");
    expect(sanitizeInboxLink("//evil.example")).toBe("/projects");
    expect(sanitizeInboxLink("/\\evil.example")).toBe("/projects");
    expect(sanitizeInboxLink("/projects\\evil")).toBe("/projects");
    expect(sanitizeInboxLink("javascript:alert(1)")).toBe("/projects");
  });

  it("lists unread items, marks individual and all items read, and deduplicates quota warnings", () => {
    db.insert(inbox)
      .values([
        { projectId, kind: "failed_check", link: `/projects/${projectId}/pipeline#T1.1`, read: false },
        { projectId, kind: "review", link: `/projects/${projectId}/review#T1.2`, read: false },
      ])
      .run();

    ensureQuotaInboxItem(db, projectId);
    ensureQuotaInboxItem(db, projectId); // duplicate unread quota should be ignored

    const list1 = listInboxItems(db);
    expect(list1.unreadCount).toBe(3);
    expect(list1.items.map((i) => i.title)).toEqual([
      "Quota warning",
      "Review needed: T1.2",
      "Check failed: T1.1",
    ]);

    const firstId = list1.items[0]!.id;
    const marked = markInboxItemRead(db, firstId);
    expect(marked.read).toBe(true);

    const list2 = listInboxItems(db);
    expect(list2.unreadCount).toBe(2);

    const allRes = markAllInboxRead(db);
    expect(allRes.updated).toBe(2);
    expect(listInboxItems(db).unreadCount).toBe(0);

    expect(() => markInboxItemRead(db, 999999)).toThrow(InboxError);
  });

  it("warns at most once per quota level and window resetsAt even after marked read", () => {
    const warnWin1 = quotaWarnKey("warning", {
      fiveHour: { utilization: 0.85, resetsAt: 1000, status: "allowed_warning" },
      sevenDay: { utilization: 0.4, resetsAt: 5000, status: "allowed" },
      overageStatus: null,
      readAt: "2026-01-01T00:00:00.000Z",
    });

    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: warnWin1 });
    expect(listInboxItems(db).unreadCount).toBe(1);

    // Owner marks the warning read
    const item = listInboxItems(db).items[0]!;
    markInboxItemRead(db, item.id);
    expect(listInboxItems(db).unreadCount).toBe(0);

    // Another usage_update for the same level + window resetsAt must NOT recreate an item
    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: warnWin1 });
    expect(listInboxItems(db).unreadCount).toBe(0);
    expect(
      db.select().from(providerQuota).get()?.lastWarnedKey,
    ).toBe(warnWin1);

    // Escalating to limited in the same window DOES warn again
    const limitedWin1 = quotaWarnKey("limited", {
      fiveHour: { utilization: 1, resetsAt: 1000, status: "rejected" },
      sevenDay: { utilization: 0.4, resetsAt: 5000, status: "allowed" },
      overageStatus: null,
      readAt: "2026-01-01T00:10:00.000Z",
    });
    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: limitedWin1 });
    expect(listInboxItems(db).unreadCount).toBe(1);

    markAllInboxRead(db);
    expect(listInboxItems(db).unreadCount).toBe(0);

    // A new window (changed resetsAt) DOES warn again
    const warnWin2 = quotaWarnKey("warning", {
      fiveHour: { utilization: 0.82, resetsAt: 2000, status: "allowed_warning" },
      sevenDay: { utilization: 0.4, resetsAt: 5000, status: "allowed" },
      overageStatus: null,
      readAt: "2026-01-01T05:00:00.000Z",
    });
    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: warnWin2 });
    expect(listInboxItems(db).unreadCount).toBe(1);
    expect(listInboxItems(db).items[0]?.link).toBe("/providers");
  });

  it("keeps the same warning key across 5-hour resets during a 7-day warning and warns again on a new 7-day reset", () => {
    const sevenDayWarn1 = quotaWarnKey("warning", {
      fiveHour: { utilization: 0.25, resetsAt: 1000, status: "allowed" },
      sevenDay: { utilization: 0.85, resetsAt: 5000, status: "allowed_warning" },
      overageStatus: null,
      readAt: "2026-01-01T00:00:00.000Z",
    });
    const sevenDayWarn2 = quotaWarnKey("warning", {
      fiveHour: { utilization: 0.1, resetsAt: 2000, status: "allowed" },
      sevenDay: { utilization: 0.87, resetsAt: 5000, status: "allowed_warning" },
      overageStatus: null,
      readAt: "2026-01-01T05:00:00.000Z",
    });

    expect(sevenDayWarn1).toBe(sevenDayWarn2);

    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: sevenDayWarn1 });
    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: sevenDayWarn2 });
    expect(db.select().from(inbox).all()).toHaveLength(1);

    const sevenDayReset = quotaWarnKey("warning", {
      fiveHour: { utilization: 0.1, resetsAt: 2500, status: "allowed" },
      sevenDay: { utilization: 0.82, resetsAt: 9000, status: "allowed_warning" },
      overageStatus: null,
      readAt: "2026-01-08T00:00:00.000Z",
    });
    expect(sevenDayReset).not.toBe(sevenDayWarn1);

    ensureQuotaInboxItem(db, projectId, { providerName: "claude", warnKey: sevenDayReset });
    expect(db.select().from(inbox).all()).toHaveLength(2);

    const capWarn1 = quotaWarnKey(
      "limited",
      {
        fiveHour: { utilization: 0.2, resetsAt: 3000, status: "allowed" },
        sevenDay: { utilization: 0.8, resetsAt: 12000, status: "allowed" },
        overageStatus: null,
        readAt: "2026-01-09T00:00:00.000Z",
      },
      80,
    );
    const capWarn2 = quotaWarnKey(
      "limited",
      {
        fiveHour: { utilization: 0.3, resetsAt: 4000, status: "allowed" },
        sevenDay: { utilization: 0.81, resetsAt: 12000, status: "allowed" },
        overageStatus: null,
        readAt: "2026-01-09T05:00:00.000Z",
      },
      80,
    );
    expect(capWarn1).toBe("limited|7d:12000");
    expect(capWarn2).toBe(capWarn1);
  });
});
