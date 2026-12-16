import { and, desc, eq } from "drizzle-orm";
import { inbox, projects, providerQuota, type DaedalusDb } from "@daedalus/db";
import type { ClaudeRateLimitReading } from "@daedalus/core/usage";

export type InboxKind = "review" | "approval" | "failed_check" | "quota";

export type InboxItem = {
  id: number;
  projectId: number;
  projectName: string;
  kind: InboxKind;
  title: string;
  link: string;
  read: boolean;
  createdAt: string;
};

export class InboxError extends Error {
  override name = "InboxError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export function sanitizeInboxLink(raw: string): string {
  if (typeof raw !== "string") return "/projects";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.includes("\\") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/projects";
  }
  return trimmed;
}

export function formatInboxTitle(kind: InboxKind, link: string): string {
  const hashIdx = link.indexOf("#");
  let fragment = "";
  if (hashIdx !== -1) {
    try {
      fragment = decodeURIComponent(link.slice(hashIdx + 1)).trim();
    } catch {
      fragment = link.slice(hashIdx + 1).trim();
    }
  }

  switch (kind) {
    case "failed_check":
      return fragment ? `Check failed: ${fragment}` : "Check failed";
    case "review":
      return fragment ? `Review needed: ${fragment}` : "Review needed";
    case "approval":
      return fragment ? `Approval needed: ${fragment}` : "Approval needed";
    case "quota":
      return "Quota warning";
  }
}

export function listInboxItems(
  db: DaedalusDb,
  opts?: { includeRead?: boolean },
): { items: InboxItem[]; unreadCount: number } {
  const includeRead = opts?.includeRead === true;
  const rows = db
    .select({
      id: inbox.id,
      projectId: inbox.projectId,
      projectName: projects.name,
      kind: inbox.kind,
      link: inbox.link,
      read: inbox.read,
      createdAt: inbox.createdAt,
    })
    .from(inbox)
    .innerJoin(projects, eq(inbox.projectId, projects.id))
    .orderBy(inbox.read, desc(inbox.id))
    .limit(100)
    .all();

  let unreadCount = 0;
  const items: InboxItem[] = [];
  for (const row of rows) {
    if (!row.read) unreadCount++;
    if (!includeRead && row.read) continue;
    const safeLink = sanitizeInboxLink(row.link);
    const kind = row.kind as InboxKind;
    items.push({
      id: row.id,
      projectId: row.projectId,
      projectName: row.projectName,
      kind,
      title: formatInboxTitle(kind, safeLink),
      link: safeLink,
      read: row.read,
      createdAt: row.createdAt,
    });
  }

  return { items, unreadCount };
}

export function markInboxItemRead(db: DaedalusDb, id: number): InboxItem {
  const existing = db
    .select({
      id: inbox.id,
      projectId: inbox.projectId,
      projectName: projects.name,
      kind: inbox.kind,
      link: inbox.link,
      read: inbox.read,
      createdAt: inbox.createdAt,
    })
    .from(inbox)
    .innerJoin(projects, eq(inbox.projectId, projects.id))
    .where(eq(inbox.id, id))
    .get();

  if (!existing) {
    throw new InboxError("Inbox item not found.", 404);
  }

  if (!existing.read) {
    db.update(inbox).set({ read: true }).where(eq(inbox.id, id)).run();
  }

  const safeLink = sanitizeInboxLink(existing.link);
  const kind = existing.kind as InboxKind;
  return {
    id: existing.id,
    projectId: existing.projectId,
    projectName: existing.projectName,
    kind,
    title: formatInboxTitle(kind, safeLink),
    link: safeLink,
    read: true,
    createdAt: existing.createdAt,
  };
}

export function markAllInboxRead(db: DaedalusDb): { updated: number } {
  const result = db.update(inbox).set({ read: true }).where(eq(inbox.read, false)).run();
  return { updated: result.changes };
}

export function quotaWarnKey(
  level: "warning" | "limited",
  reading: ClaudeRateLimitReading | null,
  weeklyCapPct: number | null = null,
): string {
  const parts: string[] = [level];
  const fiveHour = reading?.fiveHour;
  if (fiveHour && (fiveHour.status !== "allowed" || fiveHour.utilization >= 1)) {
    parts.push(`5h:${fiveHour.resetsAt ?? "none"}`);
  }
  const sevenDay = reading?.sevenDay;
  if (
    sevenDay &&
    (sevenDay.status !== "allowed" ||
      sevenDay.utilization >= 1 ||
      (weeklyCapPct !== null && sevenDay.utilization * 100 >= weeklyCapPct))
  ) {
    parts.push(`7d:${sevenDay.resetsAt ?? "none"}`);
  }
  return parts.join("|");
}

export function ensureQuotaInboxItem(
  db: DaedalusDb,
  projectId: number,
  opts?: { providerName?: string; warnKey?: string },
): void {
  if (opts?.warnKey !== undefined) {
    const providerName = opts.providerName ?? "claude";
    const warnKey = opts.warnKey;
    db.transaction((tx) => {
      const existingQuota = tx
        .select({ lastWarnedKey: providerQuota.lastWarnedKey })
        .from(providerQuota)
        .where(eq(providerQuota.providerName, providerName))
        .get();

      if (existingQuota?.lastWarnedKey === warnKey) return;

      const nowIso = new Date().toISOString();
      tx.insert(providerQuota)
        .values({
          providerName,
          lastWarnedKey: warnKey,
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: providerQuota.providerName,
          set: {
            lastWarnedKey: warnKey,
            updatedAt: nowIso,
          },
        })
        .run();

      tx.insert(inbox)
        .values({
          projectId,
          kind: "quota",
          link: "/providers",
          read: false,
        })
        .run();
    });
    return;
  }

  const existingUnread = db
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        eq(inbox.projectId, projectId),
        eq(inbox.kind, "quota"),
        eq(inbox.read, false),
      ),
    )
    .get();

  if (existingUnread) return;

  db.insert(inbox)
    .values({
      projectId,
      kind: "quota",
      link: "/providers",
      read: false,
    })
    .run();
}
