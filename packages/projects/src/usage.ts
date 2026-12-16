import { and, eq, sql } from "drizzle-orm";
import { providerQuota, providers, usage, type DaedalusDb } from "@daedalus/db";
import type {
  ClaudeRateLimitReading,
  ClaudeRateLimitWindow,
  UsageSnapshot,
} from "@daedalus/core/usage";

export class UsageError extends Error {
  override name = "UsageError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export type SetAntigravityManualUsageInput = {
  percentage?: number | null;
  usedUp?: boolean;
};

function isoWeekKey(date: Date = new Date()): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getUsageSnapshot(db: DaedalusDb): UsageSnapshot {
  const claudeRow = db
    .select()
    .from(providerQuota)
    .where(eq(providerQuota.providerName, "claude"))
    .get();
  const agRow = db
    .select()
    .from(providerQuota)
    .where(eq(providerQuota.providerName, "antigravity"))
    .get();

  let reading: ClaudeRateLimitReading | null = null;
  if (claudeRow && claudeRow.claudeReadAt) {
    const fiveHour: ClaudeRateLimitWindow | null =
      claudeRow.claudeFiveHourUtil !== null && claudeRow.claudeFiveHourStatus !== null
        ? {
            utilization: claudeRow.claudeFiveHourUtil,
            resetsAt: claudeRow.claudeFiveHourResetsAt,
            status: claudeRow.claudeFiveHourStatus,
          }
        : null;
    const sevenDay: ClaudeRateLimitWindow | null =
      claudeRow.claudeSevenDayUtil !== null && claudeRow.claudeSevenDayStatus !== null
        ? {
            utilization: claudeRow.claudeSevenDayUtil,
            resetsAt: claudeRow.claudeSevenDayResetsAt,
            status: claudeRow.claudeSevenDayStatus,
          }
        : null;

    if (fiveHour || sevenDay) {
      reading = {
        fiveHour,
        sevenDay,
        overageStatus: claudeRow.claudeOverageStatus,
        readAt: claudeRow.claudeReadAt,
      };
    }
  }

  return {
    claude: {
      reading,
      weeklyCapPct: claudeRow?.claudeWeeklyCapPct ?? null,
    },
    antigravity: {
      percentage: agRow?.agManualPct ?? null,
      usedUp: agRow?.agUsedUp ?? false,
      updatedAt: agRow?.agUpdatedAt ?? null,
    },
  };
}

export function recordClaudeRateLimit(
  db: DaedalusDb,
  reading: ClaudeRateLimitReading,
): UsageSnapshot {
  const nowIso = new Date().toISOString();
  db.transaction((tx) => {
    const existing = tx
      .select()
      .from(providerQuota)
      .where(eq(providerQuota.providerName, "claude"))
      .get();

    const fiveHourFields = reading.fiveHour
      ? {
          claudeFiveHourUtil: reading.fiveHour.utilization,
          claudeFiveHourResetsAt: reading.fiveHour.resetsAt,
          claudeFiveHourStatus: reading.fiveHour.status,
        }
      : {
          claudeFiveHourUtil: existing?.claudeFiveHourUtil ?? null,
          claudeFiveHourResetsAt: existing?.claudeFiveHourResetsAt ?? null,
          claudeFiveHourStatus: existing?.claudeFiveHourStatus ?? null,
        };

    const sevenDayFields = reading.sevenDay
      ? {
          claudeSevenDayUtil: reading.sevenDay.utilization,
          claudeSevenDayResetsAt: reading.sevenDay.resetsAt,
          claudeSevenDayStatus: reading.sevenDay.status,
        }
      : {
          claudeSevenDayUtil: existing?.claudeSevenDayUtil ?? null,
          claudeSevenDayResetsAt: existing?.claudeSevenDayResetsAt ?? null,
          claudeSevenDayStatus: existing?.claudeSevenDayStatus ?? null,
        };

    const fields = {
      ...fiveHourFields,
      ...sevenDayFields,
      claudeOverageStatus: reading.overageStatus ?? existing?.claudeOverageStatus ?? null,
      claudeReadAt: reading.readAt,
      updatedAt: nowIso,
    };

    tx.insert(providerQuota)
      .values({
        providerName: "claude",
        ...fields,
      })
      .onConflictDoUpdate({
        target: providerQuota.providerName,
        set: fields,
      })
      .run();
  });

  return getUsageSnapshot(db);
}

export function setClaudeWeeklyCap(
  db: DaedalusDb,
  weeklyCapPct: number | null,
): UsageSnapshot {
  if (
    weeklyCapPct !== null &&
    (typeof weeklyCapPct !== "number" ||
      !Number.isInteger(weeklyCapPct) ||
      weeklyCapPct < 1 ||
      weeklyCapPct > 100)
  ) {
    throw new UsageError("Weekly cap must be an integer between 1 and 100, or null.", 400);
  }
  const nowIso = new Date().toISOString();
  db.insert(providerQuota)
    .values({
      providerName: "claude",
      claudeWeeklyCapPct: weeklyCapPct,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: providerQuota.providerName,
      set: {
        claudeWeeklyCapPct: weeklyCapPct,
        updatedAt: nowIso,
      },
    })
    .run();

  return getUsageSnapshot(db);
}

export function setAntigravityManualUsage(
  db: DaedalusDb,
  input: SetAntigravityManualUsageInput,
  nowIso: string = new Date().toISOString(),
): UsageSnapshot {
  if (input.percentage !== undefined && input.percentage !== null) {
    if (
      typeof input.percentage !== "number" ||
      !Number.isInteger(input.percentage) ||
      input.percentage < 0 ||
      input.percentage > 100
    ) {
      throw new UsageError("Antigravity percentage must be an integer between 0 and 100, or null.", 400);
    }
  }
  if (input.usedUp !== undefined && typeof input.usedUp !== "boolean") {
    throw new UsageError("usedUp must be a boolean.", 400);
  }

  const existing = db
    .select()
    .from(providerQuota)
    .where(eq(providerQuota.providerName, "antigravity"))
    .get();

  const nextPct = input.percentage !== undefined ? input.percentage : (existing?.agManualPct ?? null);
  const nextUsedUp = input.usedUp !== undefined ? input.usedUp : (existing?.agUsedUp ?? false);

  db.insert(providerQuota)
    .values({
      providerName: "antigravity",
      agManualPct: nextPct,
      agUsedUp: nextUsedUp,
      agUpdatedAt: nowIso,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: providerQuota.providerName,
      set: {
        agManualPct: nextPct,
        agUsedUp: nextUsedUp,
        agUpdatedAt: nowIso,
        updatedAt: nowIso,
      },
    })
    .run();

  return getUsageSnapshot(db);
}

export function recordProviderTokens(
  db: DaedalusDb,
  providerName: string,
  tokens: number,
  now: Date = new Date(),
): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  const prov = db.select().from(providers).where(eq(providers.name, providerName)).get();
  if (!prov) return;

  const delta = Math.round(tokens);
  const week = isoWeekKey(now);
  const existing = db
    .select()
    .from(usage)
    .where(and(eq(usage.providerId, prov.id), eq(usage.week, week)))
    .get();

  if (existing) {
    db.update(usage)
      .set({ amountUsed: sql`${usage.amountUsed} + ${delta}` })
      .where(eq(usage.id, existing.id))
      .run();
  } else {
    db.insert(usage)
      .values({
        providerId: prov.id,
        week,
        amountUsed: delta,
      })
      .run();
  }
}

/**
 * Tracks the last reported context size (`used`) per live session so `usage_update` events only
 * add positive context growth (`max(0, used - prevUsed)`) to weekly provider token totals.
 */
export class SessionTokenTracker {
  private readonly lastUsedBySession = new Map<string, number>();

  recordUsage(
    db: DaedalusDb,
    sessionId: string,
    providerName: string,
    used: number,
    now: Date = new Date(),
  ): number {
    if (!Number.isFinite(used) || used < 0) return 0;
    const prev = this.lastUsedBySession.get(sessionId) ?? 0;
    const delta = Math.max(0, used - prev);
    this.lastUsedBySession.set(sessionId, used);
    if (delta > 0) {
      recordProviderTokens(db, providerName, delta, now);
    }
    return delta;
  }

  forgetSession(sessionId: string): void {
    this.lastUsedBySession.delete(sessionId);
  }
}

export function getWeeklyProviderTokens(
  db: DaedalusDb,
  now: Date = new Date(),
): Record<string, number> {
  const week = isoWeekKey(now);
  const rows = db
    .select({
      name: providers.name,
      amountUsed: usage.amountUsed,
    })
    .from(usage)
    .innerJoin(providers, eq(usage.providerId, providers.id))
    .where(eq(usage.week, week))
    .all();

  const out: Record<string, number> = {};
  for (const r of rows) {
    out[r.name] = r.amountUsed;
  }
  return out;
}
