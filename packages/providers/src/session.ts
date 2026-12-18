/**
 * ACP session manager (T3.2, SPEC#Providers, SPEC#Profiles). Starts an agent from the
 * provider registry in a project folder, streams its updates as typed events, passes its
 * permission requests to the owner (never auto-approved) and kills it, children included.
 * Grows out of the M0 spike (spikes/acp-spike.ts). No HTTP here: T3.3 forwards the events.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { assertProviderAllowed } from "@daedalus/core/profiles";
import { parseClaudeRateLimitMeta, type ClaudeRateLimitReading } from "@daedalus/core/usage";
import { SECRET_NAME } from "./redact.js";
import { attachRunLog } from "./runlog.js";
import type { ProviderEntry } from "./registry.js";

/** HTTP-shaped refusal; T3.3 answers with `status` and shows `message` to the owner. */
export class SessionError extends Error {
  override name = "SessionError";
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 410 | 502 = 400,
  ) {
    super(message);
  }
}

/** The fields of a project row a session needs. */
export type SessionProject = { id: number; name: string; localPath: string; profile: string; geminiAllowed: boolean };

export type PermissionOption = { optionId: string; name: string; kind: acp.PermissionOptionKind };

export type PermissionPolicy = "ask-owner" | "read-only" | "tools-only" | "task-edits";

export type SessionMcpServer = acp.McpServer;

const FORBIDDEN_EDIT_COMPONENTS = new Set([
  ".git",
  ".claude",
  ".gemini",
  ".agents",
  ".mcp.json",
  "agents.md",
  "claude.md",
]);

function isRestrictedPolicy(policy: PermissionPolicy): boolean {
  return policy === "read-only" || policy === "tools-only" || policy === "task-edits";
}

function extractLocationPath(loc: unknown): string | null {
  if (typeof loc === "string") {
    return loc.trim() === "" ? null : loc;
  }
  if (loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string") {
    const p = (loc as { path: string }).path;
    return p.trim() === "" ? null : p;
  }
  return null;
}

const CLAUDE_SANDBOX_META = {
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
} as const;

const CLAUDE_TASK_EDITS_META = {
  claudeCode: {
    options: {
      settingSources: [],
      strictMcpConfig: true,
      allowDangerouslySkipPermissions: false,
    },
  },
} as const;

type EventBody =
  | { type: "prompt"; text: string }
  | { type: "message"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool_call"; toolCallId: string; title: string; kind?: string; status?: string }
  | { type: "tool_call_update"; toolCallId: string; title?: string; status?: string }
  | { type: "plan"; entries: { content: string; status: string; priority: string }[] }
  | {
      type: "usage";
      used: number;
      size: number;
      cost?: { amount: number; currency: string };
      claudeRateLimit?: ClaudeRateLimitReading;
    }
  | { type: "permission"; requestId: string; title: string; toolKind?: string; options: PermissionOption[] }
  | { type: "permission_resolved"; requestId: string; outcome: "selected" | "cancelled"; optionId?: string }
  | { type: "turn_end"; stopReason: string }
  | { type: "stderr"; text: string }
  | { type: "error"; message: string }
  | { type: "exit"; code: number | null; signal: string | null };

/** What a session emits. `seq` increases by one per event, for catching up after a reconnect. */
export type AgentEvent = EventBody & { seq: number; at: string };

export type SessionManagerOptions = {
  providers: readonly ProviderEntry[];
  /** Installed version of a provider (non-npx). Default: `<command> --version`. */
  checkVersion?: (provider: ProviderEntry) => Promise<string>;
  /** Unanswered permission requests are cancelled after this. Default 10 minutes. */
  permissionTimeoutMs?: number;
  /** Events kept for reconnecting viewers. Default 2,000. */
  backlogLimit?: number;
  /** Sessions running at once. Default 2 (the Build Plan's slots). */
  maxSessions?: number;
  /** Time between SIGTERM and SIGKILL on stop. Default 3 s. */
  killGraceMs?: number;
  /** Time allowed for initialize + session/new. Default 60 s. */
  startTimeoutMs?: number;
  /** Where run logs go (T3.6). Omit to keep no logs (tests). */
  runLogDir?: string;
  /** Called whenever a session emits a usage event (T8.1). */
  onUsage?: (info: {
    sessionId: string;
    providerId: string;
    projectId: number;
    event: Extract<AgentEvent, { type: "usage" }>;
  }) => void;
};

// A blocklist, not an allowlist (ADR 0010): agents need PATH, nvm, XDG and WSL variables we
// can't list ahead of time. AUTH also covers SSH_AUTH_SOCK: agents don't push, Daedalus does.
/** Credentials inside a URL value, e.g. postgres://user:pass@host. */
const URL_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;

/** The agent's environment: ours minus Daedalus's settings and anything that looks like a secret. */
export function scrubEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("DAE_") || SECRET_NAME.test(name) || URL_USERINFO.test(value)) continue;
    out[name] = value;
  }
  return out;
}

// Cast only: Next.js types make NODE_ENV a required key of ProcessEnv.
const agentEnv = () => scrubEnv(process.env) as NodeJS.ProcessEnv;

function defaultCheckVersion(provider: ProviderEntry): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(provider.command, ["--version"], { timeout: 10_000, env: agentEnv(), shell: false }, (err, stdout, stderr) => {
      if (err) return reject(new SessionError(`Couldn't run "${provider.command} --version": ${err.message}`, 502));
      const found = /\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?/.exec(`${stdout}\n${stderr}`);
      if (!found) return reject(new SessionError(`"${provider.command} --version" printed no version`, 502));
      resolve(found[0]);
    });
  });
}

export type ProviderVersionCheck = {
  installedVersion: string | null;
  versionStatus: "ok" | "mismatch" | "unknown";
  versionError: string | null;
};

/**
 * Checks a provider's installed version against its pinned version in providers.json (T8.3).
 */
export async function checkProviderVersion(
  provider: ProviderEntry,
  checker: (p: ProviderEntry) => Promise<string> = defaultCheckVersion,
): Promise<ProviderVersionCheck> {
  if (provider.command === "npx") {
    return {
      installedVersion: provider.version,
      versionStatus: "ok",
      versionError: null,
    };
  }
  try {
    const installedVersion = await checker(provider);
    return {
      installedVersion,
      versionStatus: installedVersion === provider.version ? "ok" : "mismatch",
      versionError: null,
    };
  } catch (err) {
    return {
      installedVersion: null,
      versionStatus: "unknown",
      versionError: err instanceof Error ? err.message : String(err),
    };
  }
}

// Process groups of every running agent, killed outright if the server exits without
// stopping them (a crash, or process.exit before stopAll finished).
const liveGroups = new Set<number>();
let exitHookInstalled = false;
function trackGroup(pid: number): void {
  liveGroups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const g of liveGroups) killGroup(g, "SIGKILL");
  });
}
function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

type PendingPermission = {
  options: PermissionOption[];
  resolve: (outcome: acp.RequestPermissionOutcome) => void;
};

export class AgentSession {
  readonly id = randomUUID();
  readonly startedAt = new Date().toISOString();
  readonly permissionPolicy: PermissionPolicy;
  private sessionFolder: string;
  private readonly listeners = new Set<(e: AgentEvent) => void>();
  private readonly events: AgentEvent[] = [];
  private readonly pending = new Map<string, PendingPermission>();
  private seq = 0;
  private permissionSeq = 0;
  private busy = false;
  private prompted = false;
  private ended = false;
  private stopping: Promise<void> | null = null;
  private acpSessionId = "";
  private connection: acp.ClientConnection | null = null;
  private readonly allowedMcpTools: ReadonlySet<string>;
  private allowedMcpServers: ReadonlySet<string> = new Set();
  readonly exited: Promise<void>;

  constructor(
    readonly project: SessionProject,
    readonly providerId: string,
    private readonly child: ChildProcess,
    private readonly opts: Required<Pick<SessionManagerOptions, "permissionTimeoutMs" | "backlogLimit" | "killGraceMs">> & {
      permissionPolicy?: PermissionPolicy;
      allowedMcpTools?: readonly string[];
    },
    private readonly onEnd: (s: AgentSession) => void,
  ) {
    this.sessionFolder = project.localPath;
    this.permissionPolicy = opts.permissionPolicy ?? "ask-owner";
    this.allowedMcpTools = new Set(
      (opts.allowedMcpTools ?? []).filter((t): t is string => typeof t === "string" && t.length > 0),
    );
    this.exited = new Promise((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: string | null) => {
        if (done) return;
        done = true;
        if (child.pid) liveGroups.delete(child.pid);
        this.end();
        // Anything left in the agent's group outlived it: kill it now.
        if (child.pid) killGroup(child.pid, "SIGKILL");
        this.emit({ type: "exit", code, signal });
        resolve();
      };
      child.once("exit", finish);
      child.once("error", (err) => {
        this.emit({ type: "error", message: `Agent process: ${err.message}` });
        // A program that never started (ENOENT, EACCES) sends no "exit".
        if (child.pid === undefined) finish(null, null);
      });
    });
    child.stderr?.setEncoding("utf8").on("data", (text: string) => this.emit({ type: "stderr", text }));
  }

  /** Open the ACP connection: initialize, then session/new in the project folder. */
  async open(folder: string, timeoutMs: number, mcpServers: readonly acp.McpServer[] = []): Promise<void> {
    this.sessionFolder = folder;
    this.allowedMcpServers = new Set(
      mcpServers.map((s) => s.name).filter((n): n is string => typeof n === "string" && n.length > 0),
    );
    const { stdin, stdout } = this.child;
    if (!stdin || !stdout) throw new SessionError("Agent process has no stdio", 502);
    const stream = acp.ndJsonStream(Writable.toWeb(stdin) as WritableStream<Uint8Array>, Readable.toWeb(stdout) as ReadableStream<Uint8Array>);
    const app = acp
      .client({ name: "daedalus" })
      .onNotification(acp.methods.client.session.update, ({ params }) => this.onUpdate(params.update))
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => this.askOwner(params, signal));
    const conn = app.connect(stream);
    this.connection = conn;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SessionError(`The agent didn't start within ${Math.round(timeoutMs / 1000)} s`, 502)), timeoutMs);
    });
    const exited = this.exited.then(() => {
      throw new SessionError("The agent exited while starting", 502);
    });
    try {
      await Promise.race([
        (async () => {
          await conn.agent.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            // Agents use their own tools (as in M0): no client file system or terminal.
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          });
          const meta =
            this.permissionPolicy === "tools-only" || this.permissionPolicy === "read-only"
              ? CLAUDE_SANDBOX_META
              : this.permissionPolicy === "task-edits"
                ? CLAUDE_TASK_EDITS_META
                : undefined;
          const newSessionParams: acp.NewSessionRequest = {
            cwd: folder,
            mcpServers: [...mcpServers],
            ...(meta ? { _meta: meta } : {}),
          };
          const session = await conn.agent.request(acp.methods.agent.session.new, newSessionParams);
          this.acpSessionId = session.sessionId;
          const hasDefaultMode =
            Array.isArray(session.modes?.availableModes) &&
            session.modes.availableModes.some((m) => m.id === "default");
          if (
            isRestrictedPolicy(this.permissionPolicy) &&
            this.providerId !== "claude" &&
            !hasDefaultMode
          ) {
            throw new SessionError(
              `Provider "${this.providerId}" did not offer a "default" permission mode required for ${this.permissionPolicy} sessions.`,
              502,
            );
          }
          if (this.providerId === "claude" || hasDefaultMode) {
            try {
              await conn.agent.request(acp.methods.agent.session.setMode, {
                sessionId: session.sessionId,
                modeId: "default",
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              throw new SessionError(`Failed to set default permission mode on ${this.providerId}: ${message}`, 502);
            }
          }
        })(),
        timeout,
        exited,
      ]);
    } finally {
      clearTimeout(timer);
      exited.catch(() => undefined);
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get policy(): PermissionPolicy {
    return this.permissionPolicy;
  }

  get running(): boolean {
    return !this.ended;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get hasPrompted(): boolean {
    return this.prompted;
  }

  /** Listen to new events. Returns a function that stops listening. */
  onEvent(listener: (e: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The last events (at most `backlogLimit`), oldest first. */
  backlog(): readonly AgentEvent[] {
    return this.events;
  }

  /**
   * Send one prompt. Resolves with the stop reason when the turn ends, or "stopped" if the
   * session ends first. One prompt at a time: a second while busy is a 409.
   */
  async prompt(text: string): Promise<string> {
    this.assertLive();
    if (this.busy) throw new SessionError("The agent is still working on the last prompt.", 409);
    if (typeof text !== "string" || text.trim() === "") throw new SessionError("Type something to send.", 400);
    this.busy = true;
    this.prompted = true;
    this.emit({ type: "prompt", text });
    let stopReason: string;
    try {
      const result = await this.connection!.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.acpSessionId,
        prompt: [{ type: "text", text }],
      });
      stopReason = result.stopReason;
    } catch (err) {
      this.busy = false;
      if (this.ended || this.stopping) return "stopped";
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: "error", message });
      throw new SessionError(`The agent failed: ${message}`, 502);
    }
    // Free the session before announcing the turn end, so a listener can prompt again.
    this.busy = false;
    this.emit({ type: "turn_end", stopReason });
    return stopReason;
  }

  /** Ask the agent to stop the current turn (it answers the prompt with "cancelled"). */
  async cancel(): Promise<void> {
    this.assertLive();
    for (const id of [...this.pending.keys()]) this.settle(id, { outcome: "cancelled" });
    await this.connection!.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.acpSessionId });
  }

  /** The owner's answer to a permission request: one of its option ids, or "cancel". */
  respondPermission(requestId: string, optionId: string): void {
    if (this.permissionPolicy === "read-only" || this.permissionPolicy === "tools-only") {
      throw new SessionError(`Cannot respond to permissions on a ${this.permissionPolicy} session.`, 409);
    }
    const p = this.pending.get(requestId);
    if (!p) throw new SessionError("That permission request is no longer open.", 404);
    if (optionId === "cancel") return this.settle(requestId, { outcome: "cancelled" });
    if (!p.options.some((o) => o.optionId === optionId)) throw new SessionError("That isn't one of the offered choices.", 400);
    this.settle(requestId, { outcome: "selected", optionId });
  }

  /** Stop the agent: pending permissions cancelled, SIGTERM to its group, SIGKILL after the grace. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      for (const id of [...this.pending.keys()]) this.settle(id, { outcome: "cancelled" });
      const pid = this.child.pid;
      if (pid && this.child.exitCode === null && this.child.signalCode === null) {
        killGroup(pid, "SIGTERM");
        let timer: NodeJS.Timeout | undefined;
        const grace = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            killGroup(pid, "SIGKILL");
            resolve();
          }, this.opts.killGraceMs);
        });
        await Promise.race([this.exited, grace]);
        clearTimeout(timer);
        await this.exited;
      }
      this.connection?.close();
      this.end();
    })();
    return this.stopping;
  }

  private assertLive(): void {
    if (this.ended || this.stopping) throw new SessionError("This session has ended. Start a new one.", 410);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const id of [...this.pending.keys()]) this.settle(id, { outcome: "cancelled" });
    this.onEnd(this);
  }

  private emit(body: EventBody): void {
    const event = { ...body, seq: ++this.seq, at: new Date().toISOString() } as AgentEvent;
    this.events.push(event);
    if (this.events.length > this.opts.backlogLimit) this.events.splice(0, this.events.length - this.opts.backlogLimit);
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // A broken listener must not stop the others or the agent.
      }
    }
  }

  private async isLocationInsideSessionFolder(targetPath: string): Promise<boolean> {
    try {
      const realSession = await realpath(this.sessionFolder);
      const absPath = resolve(realSession, targetPath);
      const realTarget = await realpath(absPath);
      const rel = relative(realSession, realTarget);
      return !rel.startsWith("..") && !isAbsolute(rel);
    } catch {
      return false;
    }
  }

  private async isReadOnlyToolCallAllowed(toolCall: acp.RequestPermissionRequest["toolCall"]): Promise<boolean> {
    const kind = toolCall.kind;
    if (kind === "read" || kind === "search") {
      const locs = toolCall.locations;
      if (!Array.isArray(locs) || locs.length === 0) {
        return false;
      }
      const checks = await Promise.all(
        locs.map(async (l) => {
          const p =
            typeof l === "string"
              ? l
              : l && typeof l === "object" && typeof (l as { path?: unknown }).path === "string"
                ? (l as { path: string }).path
                : null;
          if (!p || typeof p !== "string" || p.trim() === "") return false;
          return this.isLocationInsideSessionFolder(p);
        }),
      );
      return checks.every(Boolean);
    }
    return false;
  }

  private isAllowedMcpToolCall(toolCall: acp.RequestPermissionRequest["toolCall"]): boolean {
    if (this.permissionPolicy !== "tools-only") return false;
    if (this.allowedMcpServers.size === 0 || this.allowedMcpTools.size === 0) return false;

    const meta = toolCall._meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;

    const claudeCode = (meta as Record<string, unknown>).claudeCode;
    if (!claudeCode || typeof claudeCode !== "object" || Array.isArray(claudeCode)) return false;

    const toolName = (claudeCode as Record<string, unknown>).toolName;
    const mcpServer = (claudeCode as Record<string, unknown>).mcpServer;
    if (typeof toolName !== "string") return false;
    if (!mcpServer || typeof mcpServer !== "object" || Array.isArray(mcpServer)) return false;

    const serverName = (mcpServer as Record<string, unknown>).name;
    if (typeof serverName !== "string" || serverName.length === 0) return false;
    if (!this.allowedMcpServers.has(serverName)) return false;

    const prefix = `mcp__${serverName}__`;
    if (!toolName.startsWith(prefix)) return false;
    const tool = toolName.slice(prefix.length);
    return this.allowedMcpTools.has(tool);
  }

  private async isSafeEditPath(targetPath: string, realSession: string): Promise<boolean> {
    try {
      if (
        typeof targetPath !== "string" ||
        targetPath.trim() === "" ||
        targetPath.includes("\0") ||
        targetPath.includes("\\") ||
        targetPath.endsWith("/")
      ) {
        return false;
      }

      const absTarget = resolve(realSession, targetPath);
      const rel = relative(realSession, absTarget);
      if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
        return false;
      }

      const components = rel.split(sep);
      if (components.length === 0) return false;
      if (components[0]!.toLowerCase() === "docs") return false;

      for (const comp of components) {
        if (!comp || comp === "." || comp === "..") return false;
        const lower = comp.toLowerCase();
        if (FORBIDDEN_EDIT_COMPONENTS.has(lower) || lower.startsWith(".env")) {
          return false;
        }
      }

      let cur = realSession;
      for (let i = 0; i < components.length; i++) {
        cur = join(cur, components[i]!);
        let st;
        try {
          st = await lstat(cur);
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === "ENOENT") {
            return true;
          }
          return false;
        }
        if (st.isSymbolicLink()) return false;
        if (i < components.length - 1) {
          if (!st.isDirectory()) return false;
        } else {
          if (!st.isFile() || st.nlink !== 1) return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async isTaskEditAllowed(toolCall: acp.RequestPermissionRequest["toolCall"]): Promise<boolean> {
    if (toolCall.kind !== "edit") return false;
    const locs = toolCall.locations;
    if (!Array.isArray(locs) || locs.length === 0) return false;
    if (toolCall.content !== undefined && toolCall.content !== null && !Array.isArray(toolCall.content)) {
      return false;
    }

    let realSession: string;
    try {
      realSession = await realpath(this.sessionFolder);
      const sessionStat = await lstat(realSession);
      if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) return false;
    } catch {
      return false;
    }

    const locationPaths: string[] = [];
    const resolvedLocationSet = new Set<string>();
    for (const loc of locs) {
      const p = extractLocationPath(loc);
      if (!p) return false;
      locationPaths.push(p);
      resolvedLocationSet.add(resolve(realSession, p));
    }

    const diffPaths: string[] = [];
    if (Array.isArray(toolCall.content)) {
      for (const entry of toolCall.content) {
        if (entry && typeof entry === "object" && (entry as { type?: unknown }).type === "diff") {
          const diffPath = (entry as { path?: unknown }).path;
          if (typeof diffPath !== "string" || diffPath.trim() === "") return false;
          if (!resolvedLocationSet.has(resolve(realSession, diffPath))) return false;
          diffPaths.push(diffPath);
        }
      }
    }

    const allPaths = [...locationPaths, ...diffPaths];
    try {
      const checks = await Promise.all(allPaths.map((p) => this.isSafeEditPath(p, realSession)));
      return checks.every(Boolean);
    } catch {
      return false;
    }
  }

  private async askOwner(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (this.ended || this.stopping) return { outcome: { outcome: "cancelled" } };
    const requestId = `perm-${++this.permissionSeq}`;
    const options = params.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));

    if (this.permissionPolicy === "read-only" || this.permissionPolicy === "tools-only") {
      this.emit({
        type: "permission",
        requestId,
        title: params.toolCall.title ?? "Tool call",
        ...(params.toolCall.kind ? { toolKind: params.toolCall.kind } : {}),
        options,
      });

      const isAllowed =
        (await this.isReadOnlyToolCallAllowed(params.toolCall)) ||
        (this.permissionPolicy === "tools-only" && this.isAllowedMcpToolCall(params.toolCall));

      let outcome: acp.RequestPermissionOutcome;
      if (isAllowed) {
        const allowOpt = options.find((o) => o.kind === "allow_once");
        if (allowOpt) {
          outcome = { outcome: "selected", optionId: allowOpt.optionId };
        } else {
          const rejectOpt =
            options.find((o) => o.kind === "reject_once") ??
            options.find((o) => o.kind === "reject_always");
          outcome = rejectOpt
            ? { outcome: "selected", optionId: rejectOpt.optionId }
            : { outcome: "cancelled" };
        }
      } else {
        const rejectOpt =
          options.find((o) => o.kind === "reject_once") ??
          options.find((o) => o.kind === "reject_always");
        outcome = rejectOpt
          ? { outcome: "selected", optionId: rejectOpt.optionId }
          : { outcome: "cancelled" };
      }

      this.emit({
        type: "permission_resolved",
        requestId,
        outcome: outcome.outcome,
        ...(outcome.outcome === "selected" ? { optionId: outcome.optionId } : {}),
      });

      return { outcome };
    }

    if (this.permissionPolicy === "task-edits") {
      const allowOpt = options.find((o) => o.kind === "allow_once");
      if (allowOpt && (await this.isTaskEditAllowed(params.toolCall))) {
        if (this.ended || this.stopping || signal.aborted) {
          return { outcome: { outcome: "cancelled" } };
        }
        const outcome: acp.RequestPermissionOutcome = { outcome: "selected", optionId: allowOpt.optionId };
        this.emit({
          type: "permission",
          requestId,
          title: params.toolCall.title ?? "Tool call",
          ...(params.toolCall.kind ? { toolKind: params.toolCall.kind } : {}),
          options,
        });
        this.emit({
          type: "permission_resolved",
          requestId,
          outcome: outcome.outcome,
          optionId: allowOpt.optionId,
        });
        return { outcome };
      }
      if (this.ended || this.stopping || signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, { outcome: "cancelled" }), this.opts.permissionTimeoutMs);
      const onAbort = () => this.settle(requestId, { outcome: "cancelled" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(requestId, {
        options,
        resolve: (outcome) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve({ outcome });
        },
      });
      this.emit({
        type: "permission",
        requestId,
        title: params.toolCall.title ?? "Tool call",
        ...(params.toolCall.kind ? { toolKind: params.toolCall.kind } : {}),
        options,
      });
    });
  }

  private settle(requestId: string, outcome: acp.RequestPermissionOutcome): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    p.resolve(outcome);
    this.emit({
      type: "permission_resolved",
      requestId,
      outcome: outcome.outcome,
      ...(outcome.outcome === "selected" ? { optionId: outcome.optionId } : {}),
    });
  }

  private onUpdate(u: acp.SessionNotification["update"]): void {
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content.type === "text") this.emit({ type: "message", text: u.content.text });
        break;
      case "agent_thought_chunk":
        if (u.content.type === "text") this.emit({ type: "thought", text: u.content.text });
        break;
      case "tool_call":
        this.emit({ type: "tool_call", toolCallId: u.toolCallId, title: u.title, ...(u.kind ? { kind: u.kind } : {}), ...(u.status ? { status: u.status } : {}) });
        break;
      case "tool_call_update":
        this.emit({ type: "tool_call_update", toolCallId: u.toolCallId, ...(u.title ? { title: u.title } : {}), ...(u.status ? { status: u.status } : {}) });
        break;
      case "plan":
        this.emit({ type: "plan", entries: u.entries.map((e) => ({ content: e.content, status: e.status, priority: e.priority })) });
        break;
      case "usage_update": {
        const claudeRateLimit =
          this.providerId === "claude"
            ? parseClaudeRateLimitMeta((u as { _meta?: unknown })._meta)
            : null;
        this.emit({
          type: "usage",
          used: u.used,
          size: u.size,
          ...(u.cost ? { cost: { amount: u.cost.amount, currency: u.cost.currency } } : {}),
          ...(claudeRateLimit ? { claudeRateLimit } : {}),
        });
        break;
      }
      case "current_mode_update":
        if (
          isRestrictedPolicy(this.permissionPolicy) &&
          u.currentModeId !== "default" &&
          u.currentModeId !== "plan"
        ) {
          this.emit({
            type: "error",
            message: `Session mode changed to "${u.currentModeId}" under ${this.permissionPolicy} policy; stopping session.`,
          });
          void this.stop();
        }
        break;
      default:
        break;
    }
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, AgentSession>();
  private readonly changeListeners = new Set<() => void>();
  private starting = 0;
  private readonly versions = new Map<string, Promise<string>>();
  private readonly opts: Required<Omit<SessionManagerOptions, "providers" | "runLogDir" | "onUsage">> & {
    providers: readonly ProviderEntry[];
    runLogDir?: string;
    onUsage?: SessionManagerOptions["onUsage"];
  };

  constructor(options: SessionManagerOptions) {
    this.opts = {
      checkVersion: defaultCheckVersion,
      permissionTimeoutMs: 10 * 60_000,
      backlogLimit: 2000,
      maxSessions: 2,
      killGraceMs: 3000,
      startTimeoutMs: 60_000,
      ...options,
    };
  }

  /**
   * Start an agent on a project. Every check runs before a process exists; any refusal
   * throws (SessionError with a status, or ProfileRuleError → 403) and starts nothing.
   */
  async start(
    project: SessionProject,
    providerId: string,
    opts?: {
      permissionPolicy?: PermissionPolicy;
      mcpServers?: readonly acp.McpServer[];
      allowedMcpTools?: readonly string[];
    },
  ): Promise<AgentSession> {
    const provider = this.opts.providers.find((p) => p.id === providerId);
    if (!provider) throw new SessionError(`No provider "${providerId}" in providers.json.`, 404);
    if (provider.kind !== "acp") throw new SessionError(`"${providerId}" isn't an ACP agent.`, 400);
    const permissionPolicy = opts?.permissionPolicy ?? "ask-owner";
    // The profile rules first: Work never gets Gemini, whatever the registry says (ADR 0008).
    assertProviderAllowed(project, providerId);
    if (!(provider.allowedProfiles as readonly string[]).includes(project.profile)) {
      throw new SessionError(`"${providerId}" isn't allowed on ${project.profile} projects (providers.json).`, 403);
    }
    if (
      isRestrictedPolicy(permissionPolicy) &&
      provider.enforcesPermissions !== true
    ) {
      throw new SessionError(
        `Provider "${providerId}" isn't verified to ask for permission and cannot run ${permissionPolicy} sessions.`,
        409,
      );
    }
    let folder: string;
    try {
      folder = await realpath(project.localPath);
      if (!(await stat(folder)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new SessionError(`The project folder is missing: ${project.localPath}`, 404);
    }

    if (this.sessions.size + this.starting >= this.opts.maxSessions) {
      throw new SessionError(`${this.opts.maxSessions} sessions are already running. Stop one first.`, 409);
    }
    this.starting++;
    try {
      await this.assertPinnedVersion(provider);
      return await this.launch(
        project,
        provider,
        folder,
        permissionPolicy,
        opts?.mcpServers ?? [],
        opts?.allowedMcpTools ?? [],
      );
    } finally {
      this.starting--;
    }
  }

  /** Called whenever a session starts or ends. Returns a function that stops listening. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.changeListeners) {
      try {
        l();
      } catch {
        // A broken listener must not break the others.
      }
    }
  }

  get(id: string): AgentSession | undefined {
    return this.sessions.get(id);
  }

  list(): AgentSession[] {
    return [...this.sessions.values()];
  }

  /** Stop every session (server shutdown). Resolves when every agent is gone. */
  async stopAll(): Promise<void> {
    await Promise.all(this.list().map((s) => s.stop()));
  }

  private async assertPinnedVersion(provider: ProviderEntry): Promise<void> {
    // npx entries are pinned by their package argument (checked by the registry).
    if (provider.command === "npx") return;
    let check = this.versions.get(provider.id);
    if (!check) {
      check = this.opts.checkVersion(provider);
      this.versions.set(provider.id, check);
      check.catch(() => this.versions.delete(provider.id));
    }
    const installed = await check;
    if (installed !== provider.version) {
      throw new SessionError(
        `${provider.id} is ${installed} but providers.json pins ${provider.version}. Install ${provider.version} or update the pin on purpose.`,
        409,
      );
    }
  }

  private async launch(
    project: SessionProject,
    provider: ProviderEntry,
    folder: string,
    permissionPolicy: PermissionPolicy = "ask-owner",
    mcpServers: readonly acp.McpServer[] = [],
    allowedMcpTools: readonly string[] = [],
  ): Promise<AgentSession> {
    const child = spawn(provider.command, provider.args, {
      cwd: folder,
      env: agentEnv(),
      shell: false,
      // Its own process group, so stop() reaches the agent's children too.
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.pid) trackGroup(child.pid);
    const session = new AgentSession(
      project,
      provider.id,
      child,
      { ...this.opts, permissionPolicy, allowedMcpTools },
      (s) => {
        if (this.sessions.delete(s.id)) this.changed();
      },
    );
    // Before the session does any I/O, so start-up output and failures are logged too.
    if (this.opts.runLogDir) attachRunLog(session, this.opts.runLogDir);
    if (this.opts.onUsage) {
      const onUsage = this.opts.onUsage;
      session.onEvent((event) => {
        if (event.type === "usage") {
          try {
            onUsage({ sessionId: session.id, providerId: provider.id, projectId: project.id, event });
          } catch {
            // Usage listener failures must never crash a running session.
          }
        }
      });
    }
    try {
      await session.open(folder, this.opts.startTimeoutMs, mcpServers);
    } catch (err) {
      await session.stop();
      if (err instanceof SessionError) throw err;
      throw new SessionError(`Couldn't start ${provider.id}: ${err instanceof Error ? err.message : String(err)}`, 502);
    }
    if (!session.running) throw new SessionError(`${provider.id} exited while starting.`, 502);
    this.sessions.set(session.id, session);
    this.changed();
    return session;
  }
}
