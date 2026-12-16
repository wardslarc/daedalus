import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type DaedalusDb } from "@daedalus/db";
import { evaluateAntigravityQuota, evaluateClaudeLimit } from "@daedalus/core/usage";
import {
  getUsageSnapshot,
  setAntigravityManualUsage,
  setClaudeWeeklyCap,
} from "@daedalus/projects";
import { SERVICES_KEY, type Services, type ServicesHolder } from "../../../../src/services.js";
import { POST } from "./route.js";

function makeRequest(body: unknown): Request {
  return new Request("http://127.0.0.1/api/providers/usage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/providers/usage", () => {
  let dbDir: string;
  let db: DaedalusDb;
  let prevServices: Services | undefined;
  const holder = globalThis as ServicesHolder;

  function installServices(overrides?: Partial<Pick<Services, "setClaudeWeeklyCap" | "setAntigravityManualUsage">>): void {
    const partial: Pick<
      Services,
      "db" | "setClaudeWeeklyCap" | "setAntigravityManualUsage" | "getProvidersAndUsage"
    > = {
      db,
      setClaudeWeeklyCap: overrides?.setClaudeWeeklyCap ?? ((cap) => setClaudeWeeklyCap(db, cap)),
      setAntigravityManualUsage:
        overrides?.setAntigravityManualUsage ?? ((input) => setAntigravityManualUsage(db, input)),
      getProvidersAndUsage: async () => {
        const usage = getUsageSnapshot(db);
        return {
          providers: [],
          usage,
          claudeLimit: evaluateClaudeLimit(usage.claude),
          antigravityQuota: evaluateAntigravityQuota(usage.antigravity),
        };
      },
    };
    holder[SERVICES_KEY] = partial as Services;
  }

  beforeEach(() => {
    prevServices = holder[SERVICES_KEY];
    dbDir = mkdtempSync(join(tmpdir(), "daedalus-usage-route-"));
    db = openDb(join(dbDir, "test.db"));
    installServices();
  });

  afterEach(() => {
    if (prevServices === undefined) {
      delete holder[SERVICES_KEY];
    } else {
      holder[SERVICES_KEY] = prevServices;
    }
    try {
      db.$client.close();
    } catch {
      // ignore
    }
    rmSync(dbDir, { recursive: true, force: true });
  });

  it("refuses invalid antigravity without saving a valid claudeWeeklyCapPct", async () => {
    const invalidPayloads: unknown[] = [
      { claudeWeeklyCapPct: 60, antigravity: "bad" },
      { claudeWeeklyCapPct: 60, antigravity: [] },
      { claudeWeeklyCapPct: 60, antigravity: { percentage: "50" } },
      { claudeWeeklyCapPct: 60, antigravity: { percentage: 50.5 } },
      { claudeWeeklyCapPct: 60, antigravity: { percentage: -1 } },
      { claudeWeeklyCapPct: 60, antigravity: { percentage: 101 } },
      { claudeWeeklyCapPct: 60, antigravity: { usedUp: "yes" } },
    ];

    for (const payload of invalidPayloads) {
      const res = await POST(makeRequest(payload));
      expect(res.status).toBe(400);
      expect(getUsageSnapshot(db).claude.weeklyCapPct).toBeNull();
    }
  });

  it("validates claudeWeeklyCapPct type, integer, and range before saving antigravity", async () => {
    const invalidPayloads: unknown[] = [
      { claudeWeeklyCapPct: "60", antigravity: { percentage: 40, usedUp: false } },
      { claudeWeeklyCapPct: 50.5, antigravity: { percentage: 40, usedUp: false } },
      { claudeWeeklyCapPct: 0, antigravity: { percentage: 40, usedUp: false } },
      { claudeWeeklyCapPct: 101, antigravity: { percentage: 40, usedUp: false } },
    ];

    for (const payload of invalidPayloads) {
      const res = await POST(makeRequest(payload));
      expect(res.status).toBe(400);
      expect(getUsageSnapshot(db).antigravity).toEqual({
        percentage: null,
        usedUp: false,
        updatedAt: null,
      });
    }
  });

  it("rolls back both writes in one database transaction if saving antigravity fails", async () => {
    installServices({
      setAntigravityManualUsage: () => {
        throw new Error("simulated write failure");
      },
    });

    const res = await POST(
      makeRequest({
        claudeWeeklyCapPct: 75,
        antigravity: { percentage: 30, usedUp: false },
      }),
    );

    expect(res.status).toBe(500);
    expect(getUsageSnapshot(db).claude.weeklyCapPct).toBeNull();
  });

  it("saves both claudeWeeklyCapPct and antigravity together when valid", async () => {
    const res = await POST(
      makeRequest({
        claudeWeeklyCapPct: 80,
        antigravity: { percentage: 55, usedUp: true },
      }),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      usage: {
        claude: { weeklyCapPct: number | null };
        antigravity: { percentage: number | null; usedUp: boolean };
      };
    };
    expect(json.usage.claude.weeklyCapPct).toBe(80);
    expect(json.usage.antigravity.percentage).toBe(55);
    expect(json.usage.antigravity.usedUp).toBe(true);

    const stored = getUsageSnapshot(db);
    expect(stored.claude.weeklyCapPct).toBe(80);
    expect(stored.antigravity.percentage).toBe(55);
    expect(stored.antigravity.usedUp).toBe(true);
  });
});
