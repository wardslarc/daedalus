import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderEntry } from "../src/registry.js";
import { checkProviderVersion, SessionManager, type AgentEvent } from "../src/session.js";

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

const claudeEntry: ProviderEntry = {
  id: "claude",
  kind: "acp",
  command: process.execPath,
  args: [tsxCli, fakeAgent],
  roles: ["coder"],
  allowedProfiles: ["work", "client", "personal"],
  version: "1.0.0",
  enforcesPermissions: true,
};

let manager: SessionManager | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  delete process.env.FAKE_AGENT_STARTUP_NOISE;
  delete process.env.FAKE_AGENT_RATE_LIMIT;
  await manager?.stopAll();
  manager = null;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("ACP usage_update _meta forwarding (T8.1)", () => {
  it("parses _meta['_claude/rateLimit'] on usage_update and forwards to SessionManager onUsage", async () => {
    process.env.FAKE_AGENT_STARTUP_NOISE = "1";
    process.env.FAKE_AGENT_RATE_LIMIT = "1";

    tempDir = mkdtempSync(join(tmpdir(), "sess-usage-meta-"));
    const received: { providerId: string; projectId: number; event: Extract<AgentEvent, { type: "usage" }> }[] = [];

    manager = new SessionManager({
      providers: [claudeEntry],
      checkVersion: async () => "1.0.0",
      onUsage: (info) => {
        received.push(info);
      },
    });

    await manager.start(
      { id: 7, name: "Usage", localPath: tempDir, profile: "personal", geminiAllowed: false },
      "claude",
    );

    expect(received.length).toBeGreaterThanOrEqual(1);
    const first = received[0]!;
    expect(first.providerId).toBe("claude");
    expect(first.projectId).toBe(7);
    expect(first.event.used).toBe(1200);
    expect(first.event.claudeRateLimit?.fiveHour?.utilization).toBe(0.42);
    expect(first.event.claudeRateLimit?.sevenDay?.utilization).toBe(0.66);
    expect(first.event.claudeRateLimit?.overageStatus).toBe("allowed");
  });

  it("checkProviderVersion reports ok, mismatch, and unknown", async () => {
    await expect(checkProviderVersion(claudeEntry, async () => "1.0.0")).resolves.toEqual({
      installedVersion: "1.0.0",
      versionStatus: "ok",
      versionError: null,
    });
    await expect(checkProviderVersion(claudeEntry, async () => "2.1.0")).resolves.toEqual({
      installedVersion: "2.1.0",
      versionStatus: "mismatch",
      versionError: null,
    });
    const unknown = await checkProviderVersion(claudeEntry, async () => {
      throw new Error("binary missing");
    });
    expect(unknown.versionStatus).toBe("unknown");
    expect(unknown.installedVersion).toBeNull();
    expect(unknown.versionError).toContain("binary missing");
  });
});
