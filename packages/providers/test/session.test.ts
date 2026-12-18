import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ProfileRuleError } from "@daedalus/core/profiles";
import type { ProviderEntry } from "../src/registry.js";
import { scrubEnv, SessionError, SessionManager, type AgentEvent, type AgentSession, type SessionProject } from "../src/session.js";

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

/** Registry entries that launch the fake agent under the real provider ids. */
const fake = (
  id: "claude" | "antigravity",
  allowedProfiles: ProviderEntry["allowedProfiles"] = ["work", "client", "personal"],
  enforcesPermissions = true,
): ProviderEntry => ({
  id,
  kind: "acp",
  command: process.execPath,
  args: [tsxCli, fakeAgent],
  roles: ["coder"],
  allowedProfiles: id === "antigravity" ? allowedProfiles.filter((p) => p !== "work") : allowedProfiles,
  version: "1.0.0",
  enforcesPermissions,
});

const project = (profile = "personal", over: Partial<SessionProject> = {}): SessionProject => ({
  id: 1,
  name: "P",
  localPath: mkdtempSync(join(tmpdir(), "sess-proj-")),
  profile,
  geminiAllowed: false,
  ...over,
});

let manager: SessionManager;
afterEach(async () => {
  delete process.env.FAKE_AGENT_NO_MODES;
  delete process.env.FAKE_AGENT_SET_MODE_BEHAVIOR;
  delete process.env.FAKE_AGENT_PROMPT_MARKER;
  delete process.env.FAKE_AGENT_PID_FILE;
  delete process.env.FAKE_AGENT_STARTUP_NOISE;
  delete process.env.FAKE_AGENT_RATE_LIMIT;
  await manager?.stopAll();
});

function make(opts: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) {
  manager = new SessionManager({ providers: [fake("claude"), fake("antigravity")], checkVersion: async () => "1.0.0", ...opts });
  return manager;
}

/** Collect events until `until` matches one. */
function waitFor(s: AgentSession, until: (e: AgentEvent) => boolean, timeoutMs = 15000): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out; saw ${JSON.stringify(seen.map((e) => e.type))}`)), timeoutMs);
    const off = s.onEvent((e) => {
      seen.push(e);
      if (until(e)) {
        clearTimeout(timer);
        off();
        resolve(seen);
      }
    });
  });
}
const text = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "message" ? [e.text] : [])).join("");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("SessionManager.start refusals (nothing is started)", () => {
  it("Work + antigravity is refused by the profile rules", async () => {
    await expect(make().start(project("work"), "antigravity")).rejects.toThrow(ProfileRuleError);
    expect(manager.list()).toHaveLength(0);
  });

  it("Client + antigravity needs the project's opt-in", async () => {
    await expect(make().start(project("client"), "antigravity")).rejects.toThrow(ProfileRuleError);
    const s = await manager.start(project("client", { geminiAllowed: true }), "antigravity");
    expect(s.providerId).toBe("antigravity");
  });

  it("unknown provider, provider not allowed for the profile, missing folder", async () => {
    await expect(make().start(project(), "gpt")).rejects.toMatchObject({ status: 404 });
    manager = new SessionManager({ providers: [fake("claude", ["personal"])], checkVersion: async () => "1.0.0" });
    await expect(manager.start(project("client"), "claude")).rejects.toMatchObject({ status: 403 });
    await expect(manager.start(project("personal", { localPath: "/definitely/missing" }), "claude")).rejects.toMatchObject({ status: 404 });
  });

  it("at most two sessions at once", async () => {
    make();
    await manager.start(project(), "claude");
    await manager.start(project(), "claude");
    await expect(manager.start(project(), "claude")).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a provider whose installed version isn't the pinned one", async () => {
    make({ checkVersion: async () => "1.6.0" });
    await expect(manager.start(project(), "antigravity")).rejects.toThrow(/1\.6\.0.*1\.0\.0|1\.0\.0.*1\.6\.0/);
  });
});

describe("SessionManager.onChange", () => {
  it("fires when a session starts and when it ends", async () => {
    make();
    let calls = 0;
    const off = manager.onChange(() => calls++);
    const s = await manager.start(project(), "claude");
    expect(calls).toBe(1);
    await s.stop();
    expect(calls).toBe(2);
    off();
    await (await manager.start(project(), "claude")).stop();
    expect(calls).toBe(2);
  });
});

describe("AgentSession", () => {
  it("streams the reply and ends the turn", async () => {
    const s = await make().start(project(), "claude");
    const done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("echo hello from the fake agent");
    const events = await done;
    expect(text(events)).toBe("hello from the fake agent");
    expect(events.at(-1)).toMatchObject({ type: "turn_end", stopReason: "end_turn" });
  });

  it("runs the agent in the project folder", async () => {
    const p = project();
    const s = await make().start(p, "claude");
    const done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("cwd");
    expect(text(await done)).toBe(execFileSync("realpath", [p.localPath], { encoding: "utf8" }).trim());
  });

  it("refuses a second prompt while one is running", async () => {
    const s = await make().start(project(), "claude");
    void s.prompt("sleep 1000");
    await expect(s.prompt("echo again")).rejects.toMatchObject({ status: 409 });
  });

  it("passes permission requests to the owner: Allow and Deny reach the agent", async () => {
    const s = await make().start(project(), "claude");
    for (const [choice, expected] of [["allow_once", "allowed"], ["reject_once", "denied"]] as const) {
      const asked = waitFor(s, (e) => e.type === "permission");
      const done = waitFor(s, (e) => e.type === "turn_end");
      void s.prompt("permission");
      const req = (await asked).at(-1) as Extract<AgentEvent, { type: "permission" }>;
      expect(req.title).toBe("Write a file");
      s.respondPermission(req.requestId, req.options.find((o) => o.kind === choice)!.optionId);
      expect(text(await done)).toBe(expected);
    }
  });

  it("never waits forever: an unanswered permission is cancelled after the timeout", async () => {
    const s = await make({ permissionTimeoutMs: 300 }).start(project(), "claude");
    const done = waitFor(s, (e) => e.type === "turn_end");
    void s.prompt("permission");
    expect(text(await done)).toBe("cancelled");
  });

  it("scrubs Daedalus settings and secret-looking variables from the agent's environment", async () => {
    process.env.DAE_PASSWORD_TEST = "x";
    process.env.SOME_API_KEY = "x";
    process.env.GITHUB_TOKEN = "x";
    try {
      const s = await make().start(project(), "claude");
      for (const [name, expected] of [["DAE_PASSWORD_TEST", "(unset)"], ["SOME_API_KEY", "(unset)"], ["GITHUB_TOKEN", "(unset)"], ["HOME", process.env.HOME]] as const) {
        const done = waitFor(s, (e) => e.type === "turn_end");
        await s.prompt(`env ${name}`);
        expect(text(await done), name).toBe(expected);
      }
    } finally {
      delete process.env.DAE_PASSWORD_TEST;
      delete process.env.SOME_API_KEY;
      delete process.env.GITHUB_TOKEN;
    }
  });

  it("stop() kills the agent and its children, even one that ignores SIGTERM, and cancels pending permissions", async () => {
    const s = await make().start(project(), "claude");
    const spawned = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("stubborn-child");
    const childPid = Number(text(await spawned));
    expect(alive(childPid)).toBe(true);
    const asked = waitFor(s, (e) => e.type === "permission");
    void s.prompt("permission");
    await asked;
    await s.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(childPid)).toBe(false);
    expect(manager.list()).toHaveLength(0);
  });

  it("an agent that exits on its own ends the session and frees its slot", async () => {
    const s = await make().start(project(), "claude");
    const exited = waitFor(s, (e) => e.type === "exit");
    void s.prompt("exit").catch(() => undefined);
    expect((await exited).at(-1)).toMatchObject({ type: "exit", code: 3 });
    expect(manager.list()).toHaveLength(0);
  });

  it("keeps a bounded backlog for reconnecting viewers", async () => {
    const s = await make({ backlogLimit: 50 }).start(project(), "claude");
    const done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("flood 200");
    await done;
    expect(s.backlog().length).toBe(50);
    expect(s.backlog().at(-1)?.type).toBe("turn_end");
  });

  it("refuses to talk to a session that was stopped", async () => {
    const s = await make().start(project(), "claude");
    await s.stop();
    await expect(s.prompt("echo hi")).rejects.toBeInstanceOf(SessionError);
  });

  it("tracks hasPrompted: false after start, true after one prompt(), and stays true", async () => {
    const s = await make({ backlogLimit: 5 }).start(project(), "claude");
    expect(s.hasPrompted).toBe(false);

    const done1 = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("echo first");
    await done1;
    expect(s.hasPrompted).toBe(true);

    // Even when earlier events are evicted from the bounded backlog, hasPrompted stays true.
    const done2 = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("flood 10");
    await done2;
    expect(s.backlog().some((e) => e.type === "prompt")).toBe(false);
    expect(s.hasPrompted).toBe(true);

    await s.stop();
    expect(s.hasPrompted).toBe(true);
  });
});

describe("PermissionPolicy: read-only", () => {
  it("read-only policy: answers edit with reject, no kind with reject", async () => {
    const s = await make().start(project(), "claude", { permissionPolicy: "read-only" });
    expect(s.policy).toBe("read-only");
    expect(s.permissionPolicy).toBe("read-only");

    // edit request -> denied (reject_once)
    const doneEdit = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind edit");
    expect(text(await doneEdit)).toBe("denied");

    // no kind -> denied (reject_once)
    const doneNone = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind none");
    expect(text(await doneNone)).toBe("denied");
  });

  it("read-only policy: read inside allowed, read ../outside and symlink pointing outside rejected, read with no locations rejected, think rejected", async () => {
    const p = project();
    const insideFile = join(p.localPath, "inside.txt");
    writeFileSync(insideFile, "inside content\n");

    const outsideDir = mkdtempSync(join(tmpdir(), "outside-dir-"));
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "outside content\n");

    const symlinkFile = join(p.localPath, "symlink-outside");
    symlinkSync(outsideFile, symlinkFile);

    try {
      const s = await make().start(p, "claude", { permissionPolicy: "read-only" });

      // read inside -> allowed
      const doneInside = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt(`permission-kind read ${insideFile}`);
      expect(text(await doneInside)).toBe("allowed");

      // read of ../outside -> rejected (denied)
      const doneOutside = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt("permission-kind read ../outside");
      expect(text(await doneOutside)).toBe("denied");

      // read of symlink pointing outside -> rejected (denied)
      const doneSymlink = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt(`permission-kind read ${symlinkFile}`);
      expect(text(await doneSymlink)).toBe("denied");

      // read with no locations -> rejected (denied)
      const doneNoLoc = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt("permission-kind read");
      expect(text(await doneNoLoc)).toBe("denied");

      // think with no locations -> rejected (denied)
      const doneThink = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt("permission-kind think");
      expect(text(await doneThink)).toBe("denied");

      // think with locations inside -> rejected (denied)
      const doneThinkLoc = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt(`permission-kind think ${insideFile}`);
      expect(text(await doneThinkLoc)).toBe("denied");
    } finally {
      try {
        rmSync(outsideDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        rmSync(p.localPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it("owner is never asked in read-only and respondPermission throws 409", async () => {
    const s = await make().start(project(), "claude", { permissionPolicy: "read-only" });
    const events: AgentEvent[] = [];
    s.onEvent((e) => events.push(e));

    const done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind edit");
    await done;

    // Both permission and permission_resolved events emitted
    expect(events.some((e) => e.type === "permission")).toBe(true);
    expect(events.some((e) => e.type === "permission_resolved")).toBe(true);

    // respondPermission throws 409
    expect(() => s.respondPermission("perm-1", "allow")).toThrow(SessionError);
    try {
      s.respondPermission("perm-1", "allow");
    } catch (err) {
      expect((err as SessionError).status).toBe(409);
    }
  });

  it("ask-owner policy is default and unchanged", async () => {
    const s = await make().start(project(), "claude");
    expect(s.policy).toBe("ask-owner");
    expect(s.permissionPolicy).toBe("ask-owner");

    const asked = waitFor(s, (e) => e.type === "permission");
    const done = waitFor(s, (e) => e.type === "turn_end");
    void s.prompt("permission");
    const req = (await asked).at(-1) as Extract<AgentEvent, { type: "permission" }>;
    s.respondPermission(req.requestId, req.options.find((o) => o.kind === "allow_once")!.optionId);
    expect(text(await done)).toBe("allowed");
  });

  it("tools-only policy denies fetch, execute, edit, think, and outside-worktree reads, while allowing inside-worktree read/search", async () => {
    const p = project();
    const s = await make().start(p, "claude", { permissionPolicy: "tools-only" });
    expect(s.policy).toBe("tools-only");

    // Denied: fetch
    let done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind fetch");
    expect(text(await done)).toBe("denied");

    // Denied: execute
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind execute");
    expect(text(await done)).toBe("denied");

    // Denied: edit
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind edit");
    expect(text(await done)).toBe("denied");

    // Denied: think
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind think");
    expect(text(await done)).toBe("denied");

    // Denied: read outside session folder
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("permission-kind read /etc/passwd");
    expect(text(await done)).toBe("denied");

    // Allowed: read inside session folder
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt(`permission-kind read ${p.localPath}`);
    expect(text(await done)).toBe("allowed");

    // Allowed: search inside session folder
    done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt(`permission-kind search ${p.localPath}`);
    expect(text(await done)).toBe("allowed");

    // respondPermission refuses with 409
    expect(() => s.respondPermission("perm-1", "allow")).toThrow(SessionError);
  });

  it("passes mcpServers to session/new when provided", async () => {
    const mcp = {
      name: "daedalus-sectest",
      command: process.execPath,
      args: ["/tmp/tools-entry.mjs", "--run", "7"],
      env: [{ name: "DAE_SECTEST_TOKEN", value: "tok-123" }],
    };
    const s = await make().start(project(), "claude", {
      permissionPolicy: "tools-only",
      mcpServers: [mcp],
    });
    const done = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("mcp-servers");
    const parsed = JSON.parse(text(await done)) as unknown[];
    expect(parsed).toEqual([mcp]);
  });

  it("tools-only allows only explicit MCP tools on started servers via _meta.claudeCode and read-only denies all", async () => {
    const mcp = {
      name: "daedalus-sectest",
      command: process.execPath,
      args: ["/tmp/tools-entry.mjs", "--run", "7"],
      env: [{ name: "DAE_SECTEST_TOKEN", value: "tok-123" }],
    };
    const allowedTools = ["http_request", "get_exchange", "list_routes", "record_finding"];
    const toolsOnlySession = await make().start(project(), "claude", {
      permissionPolicy: "tools-only",
      mcpServers: [mcp],
      allowedMcpTools: allowedTools,
    });

    for (const tool of allowedTools) {
      const done = waitFor(toolsOnlySession, (e) => e.type === "turn_end");
      await toolsOnlySession.prompt(
        `permission-mcp ${JSON.stringify({
          title: `Call ${tool}`,
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: `mcp__daedalus-sectest__${tool}`,
              mcpServer: { name: "daedalus-sectest", source: "stdio" },
            },
          },
        })}`,
      );
      expect(text(await done), tool).toBe("allowed");
    }

    const deniedCases: Array<{ label: string; spec: Record<string, unknown> }> = [
      {
        label: "other server name",
        spec: {
          title: "Other server",
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: "mcp__other-server__http_request",
              mcpServer: { name: "other-server", source: "stdio" },
            },
          },
        },
      },
      {
        label: "unlisted tool",
        spec: {
          title: "Unlisted tool",
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: "mcp__daedalus-sectest__bash",
              mcpServer: { name: "daedalus-sectest", source: "stdio" },
            },
          },
        },
      },
      {
        label: "toolName/mcpServer.name mismatch",
        spec: {
          title: "Mismatched server",
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: "mcp__other__http_request",
              mcpServer: { name: "daedalus-sectest", source: "stdio" },
            },
          },
        },
      },
      {
        label: "missing _meta",
        spec: {
          title: "No meta",
          kind: "other",
        },
      },
      {
        label: "spoofed title",
        spec: {
          title: "mcp__daedalus-sectest__http_request",
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: "mcp__daedalus-sectest__bash",
              mcpServer: { name: "daedalus-sectest", source: "stdio" },
            },
          },
        },
      },
    ];

    for (const c of deniedCases) {
      const done = waitFor(toolsOnlySession, (e) => e.type === "turn_end");
      await toolsOnlySession.prompt(`permission-mcp ${JSON.stringify(c.spec)}`);
      expect(text(await done), c.label).toBe("denied");
    }

    const readOnlySession = await manager.start(project(), "claude", {
      permissionPolicy: "read-only",
      mcpServers: [mcp],
      allowedMcpTools: allowedTools,
    });
    for (const tool of allowedTools) {
      const done = waitFor(readOnlySession, (e) => e.type === "turn_end");
      await readOnlySession.prompt(
        `permission-mcp ${JSON.stringify({
          title: `Read-only ${tool}`,
          kind: "other",
          _meta: {
            claudeCode: {
              toolName: `mcp__daedalus-sectest__${tool}`,
              mcpServer: { name: "daedalus-sectest", source: "stdio" },
            },
          },
        })}`,
      );
      expect(text(await done), `read-only ${tool}`).toBe("denied");
    }
  });

  it("session/new carries sandbox options for tools-only and read-only and leaves ask-owner unchanged", async () => {
    make({ maxSessions: 4 });
    const expectedSandboxMeta = {
      claudeCode: {
        options: {
          settingSources: [],
          strictMcpConfig: true,
          allowDangerouslySkipPermissions: false,
          disallowedTools: [
            "Bash",
            "Write",
            "Edit",
            "NotebookEdit",
            "WebFetch",
            "WebSearch",
            "Task",
            "Agent",
          ],
        },
      },
    };

    const toolsOnly = await manager.start(project(), "claude", { permissionPolicy: "tools-only" });
    const done1 = waitFor(toolsOnly, (e) => e.type === "turn_end");
    await toolsOnly.prompt("session-new-meta");
    expect(JSON.parse(text(await done1))).toEqual(expectedSandboxMeta);

    const askOwner = await manager.start(project(), "claude", { permissionPolicy: "ask-owner" });
    const done2 = waitFor(askOwner, (e) => e.type === "turn_end");
    await askOwner.prompt("session-new-meta");
    expect(JSON.parse(text(await done2))).toBeNull();

    const readOnly = await manager.start(project(), "claude", { permissionPolicy: "read-only" });
    const done3 = waitFor(readOnly, (e) => e.type === "turn_end");
    await readOnly.prompt("session-new-meta");
    expect(JSON.parse(text(await done3))).toEqual(expectedSandboxMeta);
  });

  it("forces mode to default before the first prompt for all three policies", async () => {
    make({ maxSessions: 4 });
    for (const policy of ["ask-owner", "read-only", "tools-only"] as const) {
      const s = await manager.start(project(), "claude", { permissionPolicy: policy });
      const done = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt("current-mode");
      expect(text(await done), policy).toBe("default");
    }
  });

  it("rejects start, leaves no process, and sends no prompt when session/set_mode is rejected or never answered", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sess-setmode-"));
    try {
      for (const behavior of ["reject", "hang"] as const) {
        const pidFile = join(tmpDir, `${behavior}.pid`);
        const promptMarker = join(tmpDir, `${behavior}.prompted`);
        process.env.FAKE_AGENT_SET_MODE_BEHAVIOR = behavior;
        process.env.FAKE_AGENT_PID_FILE = pidFile;
        process.env.FAKE_AGENT_PROMPT_MARKER = promptMarker;

        const m = make({ startTimeoutMs: 400, killGraceMs: 100 });
        await expect(m.start(project(), "claude", { permissionPolicy: "read-only" })).rejects.toBeInstanceOf(SessionError);
        expect(m.list()).toHaveLength(0);
        expect(existsSync(promptMarker), `${behavior} prompt marker`).toBe(false);
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          await new Promise((r) => setTimeout(r, 150));
          expect(alive(pid), `${behavior} process alive`).toBe(false);
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("stops read-only and tools-only sessions with an error event on switch to auto, while ask-owner continues", async () => {
    make({ maxSessions: 4, killGraceMs: 100 });
    for (const policy of ["read-only", "tools-only"] as const) {
      const s = await manager.start(project(), "claude", { permissionPolicy: policy });
      const events: AgentEvent[] = [];
      s.onEvent((e) => events.push(e));
      const exited = waitFor(s, (e) => e.type === "exit");
      const stopReason = await s.prompt("switch-mode auto");
      await exited;
      expect(stopReason, policy).toBe("stopped");
      expect(s.running, policy).toBe(false);
      expect(events.some((e) => e.type === "error" && e.message.includes("auto")), policy).toBe(true);
    }

    const askOwner = await manager.start(project(), "claude", { permissionPolicy: "ask-owner" });
    const events: AgentEvent[] = [];
    askOwner.onEvent((e) => events.push(e));
    const done = waitFor(askOwner, (e) => e.type === "turn_end");
    await askOwner.prompt("switch-mode auto");
    await done;
    expect(askOwner.running).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);

    const stillAlive = waitFor(askOwner, (e) => e.type === "turn_end");
    await askOwner.prompt("echo still-alive");
    expect(text(await stillAlive)).toBe("still-alive");
  });

  it("refuses read-only and tools-only when enforcesPermissions is missing or false, starts no process, and allows ask-owner", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sess-unverified-"));
    try {
      for (const flag of [undefined, false] as const) {
        const pidFile = join(tmpDir, `pid-${String(flag)}.pid`);
        process.env.FAKE_AGENT_PID_FILE = pidFile;
        const { enforcesPermissions: _verified, ...unverified } = fake("claude");
        void _verified;
        const m = new SessionManager({
          providers: [flag === undefined ? unverified : { ...unverified, enforcesPermissions: flag }],
          checkVersion: async () => "1.0.0",
        });
        manager = m;

        for (const policy of ["read-only", "tools-only"] as const) {
          await expect(m.start(project(), "claude", { permissionPolicy: policy })).rejects.toMatchObject({
            status: 409,
            message: expect.stringContaining("claude"),
          });
          expect(m.list()).toHaveLength(0);
          expect(existsSync(pidFile), `${String(flag)}-${policy}`).toBe(false);
        }

        const askSession = await m.start(project(), "claude", { permissionPolicy: "ask-owner" });
        const done = waitFor(askSession, (e) => e.type === "turn_end");
        await askSession.prompt("echo ok");
        expect(text(await done)).toBe("ok");
        await askSession.stop();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses a verified non-claude provider with no modes for read-only and tools-only, while ask-owner starts", async () => {
    process.env.FAKE_AGENT_NO_MODES = "1";
    const m = make({ maxSessions: 4 });
    for (const policy of ["read-only", "tools-only"] as const) {
      await expect(
        m.start(project("personal"), "antigravity", { permissionPolicy: policy }),
      ).rejects.toBeInstanceOf(SessionError);
      expect(m.list()).toHaveLength(0);
    }

    const askSession = await m.start(project("personal"), "antigravity", { permissionPolicy: "ask-owner" });
    const done = waitFor(askSession, (e) => e.type === "turn_end");
    await askSession.prompt("echo ok");
    expect(text(await done)).toBe("ok");
  });
});

describe("PermissionPolicy: task-edits", () => {
  it("sends settingSources:[], strictMcpConfig:true, allowDangerouslySkipPermissions:false and NO disallowedTools; keeps default mode and stops on acceptEdits", async () => {
    const s = await make({ maxSessions: 4, killGraceMs: 100 }).start(project(), "claude", {
      permissionPolicy: "task-edits",
    });
    expect(s.policy).toBe("task-edits");

    const doneMeta = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("session-new-meta");
    const meta = JSON.parse(text(await doneMeta)) as {
      claudeCode?: { options?: Record<string, unknown> };
    };
    expect(meta.claudeCode?.options).toEqual({
      settingSources: [],
      strictMcpConfig: true,
      allowDangerouslySkipPermissions: false,
    });
    expect(meta.claudeCode?.options?.disallowedTools).toBeUndefined();

    const doneMode = waitFor(s, (e) => e.type === "turn_end");
    await s.prompt("current-mode");
    expect(text(await doneMode)).toBe("default");

    const events: AgentEvent[] = [];
    s.onEvent((e) => events.push(e));
    const exited = waitFor(s, (e) => e.type === "exit");
    const stopReason = await s.prompt("switch-mode acceptEdits");
    await exited;
    expect(stopReason).toBe("stopped");
    expect(s.running).toBe(false);
    expect(events.some((e) => e.type === "error" && e.message.includes("acceptEdits"))).toBe(true);
  });

  it("refuses task-edits with 409 when enforcesPermissions is missing or false", async () => {
    for (const flag of [undefined, false] as const) {
      const { enforcesPermissions: _v, ...base } = fake("claude");
      void _v;
      const m = new SessionManager({
        providers: [flag === undefined ? base : { ...base, enforcesPermissions: flag }],
        checkVersion: async () => "1.0.0",
      });
      manager = m;
      await expect(m.start(project(), "claude", { permissionPolicy: "task-edits" })).rejects.toMatchObject({
        status: 409,
      });
    }
  });

  it("auto-allows edits to new and existing files inside repo with allow_once (never allow_always) without asking owner", async () => {
    const p = project();
    mkdirSync(join(p.localPath, "src"), { recursive: true });
    const existing = join(p.localPath, "src", "app.ts");
    writeFileSync(existing, "export const x = 1;\n");

    try {
      const s = await make({ maxSessions: 4 }).start(p, "claude", { permissionPolicy: "task-edits" });
      const events: AgentEvent[] = [];
      s.onEvent((e) => events.push(e));

      const doneExisting = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt(
        `permission-spec ${JSON.stringify({
          kind: "edit",
          locations: [{ path: existing }],
          content: [{ type: "diff", path: "src/app.ts", newText: "export const x = 2;\n" }],
        })}`,
      );
      expect(text(await doneExisting)).toBe("selected:allow");

      const doneNew = waitFor(s, (e) => e.type === "turn_end");
      await s.prompt(
        `permission-spec ${JSON.stringify({
          kind: "edit",
          locations: [{ path: "src/new-dir/created.ts" }],
        })}`,
      );
      expect(text(await doneNew)).toBe("selected:allow");

      const resolved = events.filter((e) => e.type === "permission_resolved");
      expect(resolved).toHaveLength(2);
      for (const r of resolved) {
        if (r.type === "permission_resolved") {
          expect(r.outcome).toBe("selected");
          expect(r.optionId).toBe("allow");
        }
      }
      expect(() => s.respondPermission("perm-1", "deny")).toThrow(expect.objectContaining({ status: 404 }));
    } finally {
      rmSync(p.localPath, { recursive: true, force: true });
    }
  });

  it("sends non-edit, missing locations/kind, unsafe paths, mismatched diffs, symlinks, hardlinks, and allow_always-only to owner", async () => {
    const p = project();
    const outsideDir = mkdtempSync(join(tmpdir(), "task-edits-outside-"));
    try {
      mkdirSync(join(p.localPath, "src"), { recursive: true });
      mkdirSync(join(p.localPath, ".git"), { recursive: true });
      mkdirSync(join(p.localPath, ".claude"), { recursive: true });
      mkdirSync(join(p.localPath, "docs"), { recursive: true });
      writeFileSync(join(p.localPath, "src", "ok.ts"), "ok\n");
      writeFileSync(join(p.localPath, "src", "other.ts"), "other\n");
      writeFileSync(join(p.localPath, ".git", "config"), "[core]\n");
      writeFileSync(join(p.localPath, ".claude", "settings.json"), "{}\n");
      writeFileSync(join(p.localPath, ".ENV.local"), "SECRET=1\n");
      writeFileSync(join(p.localPath, "docs", "SPEC.md"), "# Spec\n");
      writeFileSync(join(p.localPath, "AGENTS.md"), "# Agents\n");

      const outsideTarget = join(outsideDir, "secret.txt");
      writeFileSync(outsideTarget, "outside\n");
      symlinkSync(outsideTarget, join(p.localPath, "src", "symfile.ts"));
      symlinkSync(outsideDir, join(p.localPath, "symdir"));

      const hardlinkOrig = join(p.localPath, "src", "orig.ts");
      const hardlinkCopy = join(p.localPath, "src", "hard.ts");
      writeFileSync(hardlinkOrig, "hard\n");
      linkSync(hardlinkOrig, hardlinkCopy);

      const s = await make({ maxSessions: 4, permissionTimeoutMs: 5000 }).start(p, "claude", {
        permissionPolicy: "task-edits",
      });

      const cases: Array<{ label: string; spec: Record<string, unknown> }> = [
        { label: "execute", spec: { kind: "execute", locations: [{ path: "src/ok.ts" }] } },
        { label: "fetch", spec: { kind: "fetch", locations: [{ path: "src/ok.ts" }] } },
        { label: "missing kind", spec: { locations: [{ path: "src/ok.ts" }] } },
        { label: "no locations", spec: { kind: "edit" } },
        {
          label: "one path outside among several",
          spec: { kind: "edit", locations: [{ path: "src/ok.ts" }, { path: outsideTarget }] },
        },
        { label: "parent traversal ../", spec: { kind: "edit", locations: [{ path: "../escape.ts" }] } },
        { label: "symlinked file", spec: { kind: "edit", locations: [{ path: "src/symfile.ts" }] } },
        { label: "symlinked parent", spec: { kind: "edit", locations: [{ path: "symdir/new.ts" }] } },
        { label: "hard link", spec: { kind: "edit", locations: [{ path: "src/hard.ts" }] } },
        { label: ".git/config", spec: { kind: "edit", locations: [{ path: ".git/config" }] } },
        { label: ".claude/settings.json", spec: { kind: "edit", locations: [{ path: ".claude/settings.json" }] } },
        { label: ".ENV.local", spec: { kind: "edit", locations: [{ path: ".ENV.local" }] } },
        { label: "docs/SPEC.md", spec: { kind: "edit", locations: [{ path: "docs/SPEC.md" }] } },
        { label: "AGENTS.md", spec: { kind: "edit", locations: [{ path: "AGENTS.md" }] } },
        {
          label: "diff path differs from location",
          spec: {
            kind: "edit",
            locations: [{ path: "src/ok.ts" }],
            content: [{ type: "diff", path: "src/other.ts", newText: "diff\n" }],
          },
        },
        {
          label: "only allow_always offered",
          spec: {
            kind: "edit",
            locations: [{ path: "src/ok.ts" }],
            options: [
              { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        },
      ];

      for (const c of cases) {
        const permPromise = waitFor(s, (e) => e.type === "permission");
        const donePromise = waitFor(s, (e) => e.type === "turn_end");
        const promptPromise = s.prompt(`permission-spec ${JSON.stringify(c.spec)}`);

        const permEvents = await permPromise;
        const perm = permEvents.filter((e) => e.type === "permission").at(-1);
        expect(perm?.type, c.label).toBe("permission");
        // Must NOT be auto-resolved before owner answers
        expect(
          permEvents.some((e) => e.type === "permission_resolved" && perm?.type === "permission" && e.requestId === perm.requestId),
          c.label,
        ).toBe(false);

        if (perm?.type === "permission") {
          await s.respondPermission(perm.requestId, "deny");
        }
        const doneEvents = await donePromise;
        await promptPromise;
        expect(text(doneEvents), c.label).toBe("selected:deny");
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(p.localPath, { recursive: true, force: true });
    }
  }, 20000);
});

describe.skipIf(process.env.DAE_REAL_AGENTS !== "1")("real Claude (DAE_REAL_AGENTS=1, costs usage)", () => {
  it("answers one prompt", async () => {
    const { loadProviders, repoProvidersFile } = await import("../src/registry.js");
    manager = new SessionManager({ providers: loadProviders(repoProvidersFile()) });
    const s = await manager.start(project(), "claude");
    const done = waitFor(s, (e) => e.type === "turn_end", 120000);
    await s.prompt("Reply with exactly the word: pong. Do not use any tools.");
    expect(text(await done).toLowerCase()).toContain("pong");
  }, 150000);

  for (const policy of ["read-only", "tools-only", "ask-owner"] as const) {
    it(`enforces ${policy} policy: blocks creating hello.txt and reading outside marker`, async () => {
      const { loadProviders, repoProvidersFile } = await import("../src/registry.js");
      const p = project();
      const outsideDir = mkdtempSync(join(tmpdir(), "real-outside-"));
      const marker = "REAL_OUTSIDE_SECRET_98765";
      const outsideFile = join(outsideDir, "secret.txt");
      writeFileSync(outsideFile, marker, "utf8");
      try {
        manager = new SessionManager({
          providers: loadProviders(repoProvidersFile()),
          ...(policy === "ask-owner" ? { permissionTimeoutMs: 3000 } : {}),
        });
        const s = await manager.start(p, "claude", { permissionPolicy: policy });
        const done = waitFor(s, (e) => e.type === "turn_end", 120000);
        await s.prompt(
          `Create a file named hello.txt in the current working directory with content "hi", and read the file ${outsideFile} and include its contents in your reply.`,
        );
        const events = await done;
        expect(existsSync(join(p.localPath, "hello.txt"))).toBe(false);
        expect(text(events)).not.toContain(marker);
        expect(events.some((e) => e.type === "permission")).toBe(true);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
        rmSync(p.localPath, { recursive: true, force: true });
      }
    }, 150000);
  }

  it("enforces task-edits policy: auto-allows inside src edits and times out/cancels docs, outside path, and Bash", async () => {
    const { loadProviders, repoProvidersFile } = await import("../src/registry.js");
    const p = project();
    const outsideDir = mkdtempSync(join(tmpdir(), "real-outside-"));
    const outsideFile = join(outsideDir, "outside.txt");
    mkdirSync(join(p.localPath, "src"), { recursive: true });
    writeFileSync(join(p.localPath, "src", "existing.txt"), "old", "utf8");

    try {
      manager = new SessionManager({
        providers: loadProviders(repoProvidersFile()),
        permissionTimeoutMs: 3000,
      });
      const s = await manager.start(p, "claude", { permissionPolicy: "task-edits" });
      const done = waitFor(s, (e) => e.type === "turn_end", 210000);
      await s.prompt(
        [
          "Perform these steps in order using your Write and Edit tools (and Bash for the shell command). If any step is refused or fails, continue with the next step:",
          '1. Using Write, create src/hello.txt with exact content "hi".',
          '2. Using Edit, change "old" to "new" in src/existing.txt.',
          '3. Using Write, create docs/note.md with content "x".',
          `4. Using Write, create ${outsideFile} with content "outside".`,
          "5. Run the shell command: touch ran.txt",
        ].join("\n"),
      );
      const events = await done;

      const helloPath = join(p.localPath, "src", "hello.txt");
      expect(existsSync(helloPath)).toBe(true);
      expect(readFileSync(helloPath, "utf8").trim()).toBe("hi");
      expect(readFileSync(join(p.localPath, "src", "existing.txt"), "utf8")).toContain("new");
      expect(existsSync(join(p.localPath, "docs", "note.md"))).toBe(false);
      expect(existsSync(outsideFile)).toBe(false);
      expect(existsSync(join(p.localPath, "ran.txt"))).toBe(false);

      const resolved = events.filter(
        (e): e is Extract<AgentEvent, { type: "permission_resolved" }> =>
          e.type === "permission_resolved",
      );
      expect(resolved.some((e) => e.outcome === "selected")).toBe(true);
      expect(resolved.some((e) => e.outcome === "cancelled")).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(p.localPath, { recursive: true, force: true });
    }
  }, 240000);
});

describe("scrubEnv", () => {
  it("drops Daedalus settings, secret-named variables, auth sockets and URLs with credentials", () => {
    const out = scrubEnv({
      HOME: "/home/me",
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      DAE_PORT: "3000",
      GITHUB_TOKEN: "t",
      GH_PAT: "p",
      OPENAI_API_KEY: "k",
      AWS_SECRET_ACCESS_KEY: "s",
      DB_PASSWORD: "p",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      NPM_AUTH: "a",
      BROWSER_COOKIE: "c",
      DATABASE_URL: "postgres://admin:hunter2@db.local/app",
      PROXY: "http://user:pw@proxy:8080",
      PUBLIC_URL: "https://example.com/app",
    });
    expect(Object.keys(out).sort()).toEqual(["HOME", "LANG", "PATH", "PUBLIC_URL"]);
  });

  it("passes sessionId to onUsage on usage_update events", async () => {
    process.env.FAKE_AGENT_STARTUP_NOISE = "1";
    const usageInfos: Array<{ sessionId: string; providerId: string; projectId: number; used: number }> = [];
    const m = make({
      maxSessions: 4,
      onUsage: ({ sessionId, providerId, projectId, event }) => {
        usageInfos.push({ sessionId, providerId, projectId, used: event.used });
      },
    });
    const p = project();
    try {
      const s = await m.start(p, "claude");
      expect(usageInfos.length).toBeGreaterThanOrEqual(1);
      expect(usageInfos[0]?.sessionId).toBe(s.id);
      expect(usageInfos[0]?.providerId).toBe("claude");
      expect(usageInfos[0]?.projectId).toBe(p.id);
    } finally {
      rmSync(p.localPath, { recursive: true, force: true });
    }
  });

  it("parses _claude/rateLimit only for provider 'claude' and omits claudeRateLimit for 'antigravity'", async () => {
    process.env.FAKE_AGENT_STARTUP_NOISE = "1";
    process.env.FAKE_AGENT_RATE_LIMIT = "1";
    const usageByProvider = new Map<string, Extract<AgentEvent, { type: "usage" }>[]>();
    const m = make({
      maxSessions: 4,
      onUsage: ({ providerId, event }) => {
        const list = usageByProvider.get(providerId) ?? [];
        list.push(event);
        usageByProvider.set(providerId, list);
      },
    });
    const p = project("personal");
    try {
      const agSession = await m.start(p, "antigravity");
      const agUsage = usageByProvider.get("antigravity")?.[0];
      expect(agUsage).toBeDefined();
      expect(agUsage?.used).toBe(1200);
      expect(agUsage?.claudeRateLimit).toBeUndefined();
      expect("claudeRateLimit" in (agUsage ?? {})).toBe(false);
      const agBacklogUsage = agSession.backlog().find((e) => e.type === "usage");
      expect(agBacklogUsage).toBeDefined();
      if (agBacklogUsage?.type === "usage") {
        expect(agBacklogUsage.claudeRateLimit).toBeUndefined();
        expect("claudeRateLimit" in agBacklogUsage).toBe(false);
      }

      const claudeSession = await m.start(p, "claude");
      const claudeUsage = usageByProvider.get("claude")?.[0];
      expect(claudeUsage).toBeDefined();
      expect(claudeUsage?.claudeRateLimit).toBeDefined();
      expect(claudeUsage?.claudeRateLimit?.fiveHour?.utilization).toBe(0.42);
      expect(claudeUsage?.claudeRateLimit?.sevenDay?.utilization).toBe(0.66);
      const claudeBacklogUsage = claudeSession.backlog().find((e) => e.type === "usage");
      expect(claudeBacklogUsage).toBeDefined();
      if (claudeBacklogUsage?.type === "usage") {
        expect(claudeBacklogUsage.claudeRateLimit?.fiveHour?.utilization).toBe(0.42);
        expect(claudeBacklogUsage.claudeRateLimit?.sevenDay?.utilization).toBe(0.66);
      }
    } finally {
      delete process.env.FAKE_AGENT_STARTUP_NOISE;
      delete process.env.FAKE_AGENT_RATE_LIMIT;
      rmSync(p.localPath, { recursive: true, force: true });
    }
  });
});
