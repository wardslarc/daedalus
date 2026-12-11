import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  openDb,
  projects,
  sectestExchanges,
  sectestRuns,
  shapingState,
  uatAppConfig,
  type DaedalusDb,
} from "@daedalus/db";
import {
  checkTarget,
  discoverRoutes,
  getActiveSectestRun,
  getToolsEntryScriptPath,
  recoverSecurityTestRunsOnStartup,
  SectestError,
  startInstance,
  startScopedProxy,
  startSectestControlServer,
  startSecurityTestRuntime,
  stopAllSecurityTestRuns,
  stopInstance,
  stopSecurityTestRun,
  type ProxyExchangeRecord,
} from "../src/index.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function ensureSectestTables(db: DaedalusDb): void {
  db.$client.exec(`
    CREATE TABLE IF NOT EXISTS sectest_runs (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      project_id integer NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      release_version text NOT NULL,
      head_sha text NOT NULL,
      status text NOT NULL CHECK (status in ('starting', 'running', 'done', 'stopped', 'error')),
      instance_port integer,
      proxy_port integer,
      budgets text NOT NULL,
      requests_count integer DEFAULT 0 NOT NULL,
      bytes_count integer DEFAULT 0 NOT NULL,
      error text,
      started_at text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
      ended_at text
    );
    CREATE UNIQUE INDEX IF NOT EXISTS sectest_runs_active_project_unique
      ON sectest_runs (project_id)
      WHERE status in ('starting', 'running');
    CREATE TABLE IF NOT EXISTS sectest_exchanges (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      run_id integer NOT NULL REFERENCES sectest_runs(id) ON DELETE CASCADE,
      seq integer NOT NULL,
      method text NOT NULL,
      path text NOT NULL,
      request_headers text,
      request_body text,
      status integer,
      response_headers text,
      response_body text,
      refused_reason text,
      created_at text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
      UNIQUE (run_id, seq)
    );
  `);
}

function startHttpServer(
  handler: http.RequestListener,
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      });
    });
  });
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: "",
      });
    });
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe("Security test runtime (T6.9a, ADR 0028)", () => {
  let testDir: string;
  let dataDir: string;
  let repoDir: string;
  let db: DaedalusDb;
  let projectId: number;
  let headSha: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "dae-sectest-"));
    dataDir = join(testDir, "data");
    repoDir = join(testDir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@example.com");
    git(repoDir, "config", "user.name", "Test");

    // Fixture HTTP server script in repo
    writeFileSync(
      join(repoDir, "server.mjs"),
      `import http from "node:http";
const port = Number(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const mode = process.env.FIXTURE_MODE || "ok";
if (mode === "silent") {
  setInterval(() => {}, 10000);
} else {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url, port }));
  });
  srv.listen(port, host);
}
`,
    );
    mkdirSync(join(repoDir, "app", "api", "health"), { recursive: true });
    writeFileSync(
      join(repoDir, "app", "api", "health", "route.ts"),
      `export async function GET() { return new Response("ok"); }\n`,
    );

    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init fixture");
    git(repoDir, "checkout", "-b", "daedalus/release-v1.0.0");
    headSha = git(repoDir, "rev-parse", "HEAD");

    db = openDb(":memory:");
    ensureSectestTables(db);

    const insertedProject = db
      .insert(projects)
      .values({
        name: "sectest-fixture",
        localPath: repoDir,
        profile: "personal",
      })
      .returning()
      .get();
    projectId = insertedProject.id;

    db.insert(shapingState)
      .values({
        projectId,
        activeMilestoneVersion: "v1.0.0",
        activeMilestoneCode: "M1",
        activeMilestoneBranch: "daedalus/release-v1.0.0",
        activeMilestoneFrozen: true,
      })
      .run();

    db.insert(uatAppConfig)
      .values({
        projectId,
        startCommand: "node server.mjs",
        appUrl: "http://127.0.0.1:4999",
      })
      .run();
  });

  afterEach(async () => {
    await stopAllSecurityTestRuns(db, dataDir);
    db.$client.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  describe("checkTarget", () => {
    it("allows origin-form paths and exact absolute origin with matching Host", () => {
      expect(checkTarget("/", "127.0.0.1:4100", 4100)).toEqual({ ok: true, path: "/" });
      expect(checkTarget("/api/x?y=1", "127.0.0.1:4100", 4100)).toEqual({
        ok: true,
        path: "/api/x?y=1",
      });
      expect(
        checkTarget("http://127.0.0.1:4100/api/x?y=1", "127.0.0.1:4100", 4100),
      ).toEqual({
        ok: true,
        path: "/api/x?y=1",
      });
    });

    it("refuses every forbidden host, scheme, encoding, userinfo, CONNECT, and mismatched Host", () => {
      const refusedCases: Array<[string, string | undefined, string?]> = [
        ["http://evil.com:4100/", "evil.com:4100"],
        ["http://127.0.0.1:9999/", "127.0.0.1:9999"],
        ["http://localhost:4100/", "localhost:4100"],
        ["/api/x", "localhost:4100"],
        ["/api/x", "127.0.0.1:9999"],
        ["/api/x", undefined],
        ["http://[::1]:4100/", "[::1]:4100"],
        ["http://0.0.0.0:4100/", "0.0.0.0:4100"],
        ["http://127.0.0.2:4100/", "127.0.0.2:4100"],
        ["http://2130706433:4100/", "2130706433:4100"],
        ["http://0x7f000001:4100/", "0x7f000001:4100"],
        ["http://0177.0.0.1:4100/", "0177.0.0.1:4100"],
        ["http://user:pass@127.0.0.1:4100/", "127.0.0.1:4100"],
        ["http://@127.0.0.1:4100/", "127.0.0.1:4100"],
        ["https://127.0.0.1:4100/", "127.0.0.1:4100"],
        ["127.0.0.1:4100", "127.0.0.1:4100", "CONNECT"],
        ["http://127.0.0.1:4100/ok", "127.0.0.1:4100", "CONNECT"],
        ["http://127.0.0.1:4100/ok", "evil.com:4100"],
        ["http://127.0.0.1%00:4100/", "127.0.0.1:4100"],
        ["http://127.0.0.1..:4100/", "127.0.0.1:4100"],
        ["//evil.com/path", "127.0.0.1:4100"],
      ];

      for (const [target, host, method] of refusedCases) {
        const res = checkTarget(target, host, 4100, method);
        expect(res.ok, `Expected refusal for ${method ?? "GET"} ${target} (Host: ${host})`).toBe(
          false,
        );
      }
    });
  });

  describe("startScopedProxy integration", () => {
    it("forwards valid requests, blocks foreign/CONNECT/localhost/decimal IP, does not follow 302, enforces caps/timeouts/budgets, and masks cookies", async () => {
      let foreignHits = 0;
      const foreign = await startHttpServer((_req, res) => {
        foreignHits += 1;
        res.writeHead(200);
        res.end("foreign");
      });

      const target = await startHttpServer((req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(302, {
            location: `http://127.0.0.1:${foreign.port}/steal`,
            "set-cookie": "session=secret-cookie-value; HttpOnly",
          });
          res.end("redirecting");
          return;
        }
        if (req.url === "/big") {
          res.writeHead(200);
          res.end(Buffer.alloc(1024 * 1024 + 128, "a"));
          return;
        }
        if (req.url === "/slow") {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200);
              res.end("late");
            }
          }, 500);
          return;
        }
        res.writeHead(200, {
          "content-type": "text/plain",
          "set-cookie": "sid=supersecret123",
        });
        res.end("hello-target");
      });

      const exchanges: ProxyExchangeRecord[] = [];
      let exhaustedReason: string | null = null;

      const proxy = await startScopedProxy({
        targetPort: target.port,
        budgets: { maxRequests: 10, maxSeconds: 30, maxBytes: 1024 * 1024 * 5 },
        requestTimeoutMs: 120,
        onExchange: (ex) => {
          exchanges.push(ex);
        },
        onBudgetExhausted: (reason) => {
          exhaustedReason = reason;
        },
      });

      try {
        // 1. Valid request reaches target + masks cookies/auth
        const okRes = await rawHttpRequest({
          port: proxy.port,
          path: "/hello",
          headers: {
            authorization: "Bearer secret-token-12345",
            cookie: "session=my-secret-cookie",
          },
        });
        expect(okRes.status).toBe(200);
        expect(okRes.body).toBe("hello-target");
        expect(exchanges[0]?.requestHeaders.authorization).toBe("[REDACTED]");
        expect(exchanges[0]?.requestHeaders.cookie).toBe("[REDACTED]");
        expect(exchanges[0]?.responseHeaders?.["set-cookie"]).toBe("[REDACTED]");

        // 2. Absolute-form to foreign port -> 403, foreign sees 0 requests
        const foreignRes = await rawHttpRequest({
          port: proxy.port,
          path: `http://127.0.0.1:${foreign.port}/secret`,
          headers: { host: `127.0.0.1:${foreign.port}` },
        });
        expect(foreignRes.status).toBe(403);

        // 3. localhost Host -> 403
        const localhostRes = await rawHttpRequest({
          port: proxy.port,
          path: "/hello",
          headers: { host: `localhost:${proxy.port}` },
        });
        expect(localhostRes.status).toBe(403);

        // 4. Decimal IP -> 403
        const decimalRes = await rawHttpRequest({
          port: proxy.port,
          path: `http://2130706433:${target.port}/hello`,
          headers: { host: `2130706433:${target.port}` },
        });
        expect(decimalRes.status).toBe(403);

        // 5. CONNECT -> 403
        const connectRes = await rawHttpRequest({
          port: proxy.port,
          method: "CONNECT",
          path: `127.0.0.1:${foreign.port}`,
        });
        expect(connectRes.status).toBe(403);

        // 6. 302 to foreign server is returned, NOT followed
        const redirRes = await rawHttpRequest({
          port: proxy.port,
          path: "/redirect",
        });
        expect(redirRes.status).toBe(302);
        expect(redirRes.headers.location).toBe(`http://127.0.0.1:${foreign.port}/steal`);
        expect(foreignHits).toBe(0);

        // 7. Body cap: request > 1 MiB -> 413, response > 1 MiB -> 502
        const bigReqRes = await rawHttpRequest({
          port: proxy.port,
          method: "POST",
          path: "/hello",
          body: Buffer.alloc(1024 * 1024 + 64, "b"),
        });
        expect(bigReqRes.status).toBe(413);

        const bigRespRes = await rawHttpRequest({
          port: proxy.port,
          path: "/big",
        });
        expect(bigRespRes.status).toBe(502);

        // 8. Per-request timeout -> 504
        const slowRes = await rawHttpRequest({
          port: proxy.port,
          path: "/slow",
        });
        expect(slowRes.status).toBe(504);

        // 9. Request budget (10th request succeeds or 11th triggers 429)
        await rawHttpRequest({ port: proxy.port, path: "/hello" });
        const overBudget = await rawHttpRequest({ port: proxy.port, path: "/hello" });
        expect(overBudget.status).toBe(429);
        expect(exhaustedReason).toBe("maxRequests");
      } finally {
        await proxy.stop();
        await target.close();
        await foreign.close();
      }
    });

    it("enforces byte budget and ends the run", async () => {
      const target = await startHttpServer((_req, res) => {
        res.writeHead(200);
        res.end("0123456789abcdef"); // 16 bytes
      });
      let exhausted: string | null = null;
      const proxy = await startScopedProxy({
        targetPort: target.port,
        budgets: { maxRequests: 100, maxSeconds: 30, maxBytes: 20 },
        onExchange: () => {},
        onBudgetExhausted: (r) => {
          exhausted = r;
        },
      });
      try {
        const r1 = await rawHttpRequest({ port: proxy.port, path: "/a" });
        expect(r1.status).toBe(200);
        const r2 = await rawHttpRequest({ port: proxy.port, path: "/b" });
        expect(r2.status).toBe(429);
        expect(exhausted).toBe("maxBytes");
      } finally {
        await proxy.stop();
        await target.close();
      }
    });

    it("logs a timed-out request once and counts its bytes once", async () => {
      const target = await startHttpServer(() => {
        // intentionally never answer
      });
      const exchanges: ProxyExchangeRecord[] = [];
      const proxy = await startScopedProxy({
        targetPort: target.port,
        budgets: { maxRequests: 10, maxSeconds: 30, maxBytes: 24 },
        requestTimeoutMs: 60,
        onExchange: (ex) => {
          exchanges.push(ex);
        },
      });
      try {
        const body = "payload-1234"; // 12 bytes
        const r1 = await rawHttpRequest({
          port: proxy.port,
          method: "POST",
          path: "/hang",
          body,
        });
        expect(r1.status).toBe(504);

        await new Promise((r) => setTimeout(r, 80));
        expect(exchanges).toHaveLength(1);
        expect(exchanges[0]?.status).toBe(504);
        expect(exchanges[0]?.bytesCounted).toBe(12);

        // Second 12-byte timed-out request fits in maxBytes=24 only if r1 counted 12 bytes once
        const r2 = await rawHttpRequest({
          port: proxy.port,
          method: "POST",
          path: "/hang",
          body,
        });
        expect(r2.status).toBe(504);

        await new Promise((r) => setTimeout(r, 80));
        expect(exchanges).toHaveLength(2);
        expect(exchanges[1]?.bytesCounted).toBe(12);
      } finally {
        await proxy.stop();
        await target.close();
      }
    });
  });

  describe("discoverRoutes security", () => {
    it("skips symlinked directories and route files pointing outside, ignores .git and node_modules, and stops at depth limit", () => {
      const outsideDir = join(testDir, "outside-secret");
      mkdirSync(join(outsideDir, "app", "api", "secret"), { recursive: true });
      writeFileSync(
        join(outsideDir, "app", "api", "secret", "route.ts"),
        "export async function GET() { return new Response('secret'); }\n",
      );
      writeFileSync(
        join(outsideDir, "express-secret.ts"),
        `app.get("/secret-leak", () => {});\n`,
      );

      const wtDir = join(testDir, "wt-routes");
      mkdirSync(join(wtDir, "app", "api", "ok"), { recursive: true });
      writeFileSync(
        join(wtDir, "app", "api", "ok", "route.ts"),
        "export async function GET() { return new Response('ok'); }\n",
      );

      // Symlinked directory pointing outside worktree
      symlinkSync(outsideDir, join(wtDir, "linked-dir"), "dir");

      // Symlinked route file and express file pointing outside worktree
      mkdirSync(join(wtDir, "app", "api", "linked"), { recursive: true });
      symlinkSync(
        join(outsideDir, "app", "api", "secret", "route.ts"),
        join(wtDir, "app", "api", "linked", "route.ts"),
      );
      symlinkSync(join(outsideDir, "express-secret.ts"), join(wtDir, "linked-express.ts"));

      // Ignored directories
      mkdirSync(join(wtDir, "node_modules", "pkg", "app", "api", "ignored"), { recursive: true });
      writeFileSync(
        join(wtDir, "node_modules", "pkg", "app", "api", "ignored", "route.ts"),
        "export async function GET() {}\n",
      );
      mkdirSync(join(wtDir, ".git", "app", "api", "gitignored"), { recursive: true });
      writeFileSync(
        join(wtDir, ".git", "app", "api", "gitignored", "route.ts"),
        "export async function GET() {}\n",
      );

      // Oversized file (> 256 KiB)
      writeFileSync(
        join(wtDir, "big.ts"),
        `${" ".repeat(256 * 1024 + 64)}app.get("/huge", () => {});\n`,
      );

      // Deep tree beyond depth limit (12)
      let deepDir = wtDir;
      for (let i = 1; i <= 13; i += 1) {
        deepDir = join(deepDir, `d${i}`);
      }
      mkdirSync(join(deepDir, "app", "api", "too-deep"), { recursive: true });
      writeFileSync(
        join(deepDir, "app", "api", "too-deep", "route.ts"),
        "export async function GET() {}\n",
      );

      const routes = discoverRoutes(wtDir);
      expect(routes.some((r) => r.path === "/api/ok")).toBe(true);
      expect(routes.some((r) => r.path.includes("secret"))).toBe(false);
      expect(routes.some((r) => r.path.includes("linked"))).toBe(false);
      expect(routes.some((r) => r.path.includes("too-deep"))).toBe(false);
      expect(routes.some((r) => r.path.includes("ignored"))).toBe(false);
      expect(routes.some((r) => r.path === "/huge")).toBe(false);
    });
  });

  describe("tools server over real stdio", () => {
    it("handles initialize, tools/list, strict validation, http_request, get_exchange, list_routes, wrong token, unknown method, and oversize lines", async () => {
      const target = await startHttpServer((req, res) => {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=secret" });
        res.end(JSON.stringify({ path: req.url, method: req.method }));
      });

      const runRow = db
        .insert(sectestRuns)
        .values({
          projectId,
          releaseVersion: "v1.0.0",
          headSha,
          status: "running",
          instancePort: target.port,
          budgets: { maxRequests: 50, maxSeconds: 60, maxBytes: 1024 * 1024 },
        })
        .returning()
        .get();

      const proxy = await startScopedProxy({
        targetPort: target.port,
        budgets: { maxRequests: 50, maxSeconds: 60, maxBytes: 1024 * 1024 },
        onExchange: (ex) => {
          db.insert(sectestExchanges)
            .values({
              runId: runRow.id,
              seq: ex.seq,
              method: ex.method,
              path: ex.path,
              requestHeaders: ex.requestHeaders,
              requestBody: ex.requestBody,
              status: ex.status,
              responseHeaders: ex.responseHeaders,
              responseBody: ex.responseBody,
              refusedReason: ex.refusedReason,
            })
            .run();
        },
      });

      const control = await startSectestControlServer();
      const token = "test-secret-token-abc";
      control.registerRun({
        runId: runRow.id,
        token,
        proxyPort: proxy.port,
        worktreeDir: repoDir,
        db,
      });

      const child = spawn("node", [getToolsEntryScriptPath(), "--run", String(runRow.id)], {
        env: {
          ...process.env,
          DAE_SECTEST_CONTROL_PORT: String(control.port),
          DAE_SECTEST_TOKEN: token,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      const pendingLines: string[] = [];
      let wake: (() => void) | null = null;
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.trim()) {
            pendingLines.push(line);
            wake?.();
          }
        }
      });

      const nextResponse = async (): Promise<Record<string, unknown>> => {
        while (pendingLines.length === 0) {
          await new Promise<void>((res) => {
            wake = res;
          });
          wake = null;
        }
        return JSON.parse(pendingLines.shift()!) as Record<string, unknown>;
      };

      const send = (obj: unknown) => {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      };

      try {
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
        const initRes = await nextResponse();
        expect(initRes.id).toBe(1);
        expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
          "daedalus-sectest-tools",
        );

        send({ jsonrpc: "2.0", method: "notifications/initialized" });

        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const listRes = await nextResponse();
        const toolNames = (listRes.result as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNames).toEqual(["http_request", "get_exchange", "list_routes", "record_finding"]);

        // Refused inputs
        for (const badArgs of [
          { method: "GET", path: "//evil.com" },
          { method: "GET", path: `http://127.0.0.1:${target.port}/` },
          { method: "GET", path: "/ok", headers: { Host: "evil.com" } },
          { method: "CONNECT", path: "/ok" },
        ]) {
          send({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "http_request", arguments: badArgs },
          });
          const errRes = await nextResponse();
          expect(errRes.error).toBeTruthy();
        }

        // Good http_request
        send({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "http_request", arguments: { method: "GET", path: "/api/ping?x=1" } },
        });
        const goodRes = await nextResponse();
        const goodPayload = JSON.parse(
          (goodRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { exchangeId: number; status: number; body: string };
        expect(goodPayload.status).toBe(200);
        expect(goodPayload.exchangeId).toBeGreaterThan(0);

        // get_exchange
        send({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_exchange", arguments: { id: goodPayload.exchangeId } },
        });
        const getExRes = await nextResponse();
        const exPayload = JSON.parse(
          (getExRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { path: string; responseHeaders: Record<string, string> };
        expect(exPayload.path).toBe("/api/ping?x=1");
        expect(exPayload.responseHeaders["set-cookie"]).toBe("[REDACTED]");

        // list_routes
        send({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "list_routes", arguments: {} },
        });
        const routesRes = await nextResponse();
        const routesPayload = JSON.parse(
          (routesRes.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { routes: Array<{ path: string }> };
        expect(routesPayload.routes.some((r) => r.path === "/api/health")).toBe(true);

        // Unknown method -> -32601
        send({ jsonrpc: "2.0", id: 7, method: "resources/list" });
        const unknownRes = await nextResponse();
        expect((unknownRes.error as { code: number }).code).toBe(-32601);

        // Oversize line (> 2 MiB) -> refused
        child.stdin.write(`${"x".repeat(2 * 1024 * 1024 + 64)}\n`);
        const oversizeRes = await nextResponse();
        expect((oversizeRes.error as { code: number }).code).toBe(-32600);

        // Wrong token directly against control endpoint -> 401
        const badTokenRes = await rawHttpRequest({
          port: control.port,
          method: "POST",
          path: `/sectest/runs/${runRow.id}/tools/list_routes`,
          headers: {
            "content-type": "application/json",
            "x-sectest-token": "wrong-token",
          },
          body: JSON.stringify({ arguments: {} }),
        });
        expect(badTokenRes.status).toBe(401);
      } finally {
        child.stdin.end();
        child.kill("SIGKILL");
        await control.stop();
        await proxy.stop();
        await target.close();
      }
    });
  });

  describe("instance and runs lifecycle", () => {
    it("starts a fixture app with PORT, stops its process group and removes the worktree", async () => {
      const handle = await startInstance({
        dataDir,
        projectId,
        runId: 1,
        repoPath: repoDir,
        headSha,
        startCommand: "node server.mjs",
        startupTimeoutMs: 10_000,
        killGraceMs: 300,
      });

      expect(existsSync(handle.worktreeDir)).toBe(true);
      const res = await fetch(`http://127.0.0.1:${handle.port}/probe`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; port: number };
      expect(body.ok).toBe(true);
      expect(body.port).toBe(handle.port);

      await stopInstance(handle);

      expect(existsSync(handle.worktreeDir)).toBe(false);
      expect(existsSync(handle.runDir)).toBe(false);
      // Process group should be gone
      expect(() => process.kill(-handle.pid, 0)).toThrow();
    });

    it("refuses when the picked port already answers", async () => {
      const occupied = await startHttpServer((_req, res) => {
        res.writeHead(200);
        res.end("occupied");
      });
      try {
        await expect(
          startInstance({
            dataDir,
            projectId,
            runId: 2,
            repoPath: repoDir,
            headSha,
            startCommand: "node server.mjs",
            portPicker: async () => occupied.port,
          }),
        ).rejects.toThrow(/already answers/i);
      } finally {
        await occupied.close();
      }
    });

    it("times out on an app that never listens and cleans up process group and worktree", async () => {
      await expect(
        startInstance({
          dataDir,
          projectId,
          runId: 3,
          repoPath: repoDir,
          headSha,
          startCommand: "FIXTURE_MODE=silent node server.mjs",
          startupTimeoutMs: 600,
          killGraceMs: 200,
        }),
      ).rejects.toThrow(/did not answer/i);

      expect(existsSync(join(dataDir, "sectest", String(projectId), "3"))).toBe(false);
    });

    it("enforces start preconditions, concurrent run lock, stop, and startup recovery", async () => {
      // Missing UAT config -> refused
      db.delete(uatAppConfig).where(eq(uatAppConfig.projectId, projectId)).run();
      await expect(startSecurityTestRuntime({ db, dataDir }, projectId)).rejects.toThrow(
        SectestError,
      );

      // Restore UAT config, remove active release -> refused
      db.insert(uatAppConfig)
        .values({ projectId, startCommand: "node server.mjs", appUrl: "http://127.0.0.1:4999" })
        .run();
      db.update(shapingState)
        .set({ activeMilestoneFrozen: false })
        .where(eq(shapingState.projectId, projectId))
        .run();
      await expect(startSecurityTestRuntime({ db, dataDir }, projectId)).rejects.toThrow(
        SectestError,
      );

      // Restore active release and start runtime
      db.update(shapingState)
        .set({ activeMilestoneFrozen: true })
        .where(eq(shapingState.projectId, projectId))
        .run();

      const started = await startSecurityTestRuntime(
        { db, dataDir, startupTimeoutMs: 10_000, killGraceMs: 300 },
        projectId,
        { maxRequests: 10, maxSeconds: 60, maxBytes: 1024 * 1024 },
      );

      expect(started.run.status).toBe("running");
      expect(started.run.instancePort).toBeGreaterThan(0);
      expect(started.run.proxyPort).toBeGreaterThan(0);

      // Concurrent run refused
      await expect(startSecurityTestRuntime({ db, dataDir }, projectId)).rejects.toThrow(
        /already active/i,
      );

      const stopped = await stopSecurityTestRun({ db, dataDir }, projectId);
      expect(stopped.status).toBe("stopped");
      expect(
        existsSync(join(dataDir, "sectest", String(projectId), String(started.run.id))),
      ).toBe(false);

      // Startup recovery cleans leftover running rows and directories
      const stale = db
        .insert(sectestRuns)
        .values({
          projectId,
          releaseVersion: "v1.0.0",
          headSha,
          status: "running",
          budgets: { maxRequests: 10, maxSeconds: 60, maxBytes: 1024 },
        })
        .returning()
        .get();
      const staleDir = join(dataDir, "sectest", String(projectId), String(stale.id));
      mkdirSync(staleDir, { recursive: true });

      recoverSecurityTestRunsOnStartup(db, dataDir);
      const recovered = db.select().from(sectestRuns).where(eq(sectestRuns.id, stale.id)).get();
      expect(recovered?.status).toBe("error");
      expect(recovered?.error).toBe("server restarted");
      expect(existsSync(staleDir)).toBe(false);
    });

    it("ends an idle run at maxSeconds, stops proxy and instance, and removes worktree", async () => {
      const started = await startSecurityTestRuntime(
        { db, dataDir, startupTimeoutMs: 10_000, killGraceMs: 300 },
        projectId,
        { maxRequests: 10, maxSeconds: 0.4, maxBytes: 1024 * 1024 },
      );

      const runDir = join(dataDir, "sectest", String(projectId), String(started.run.id));
      expect(existsSync(runDir)).toBe(true);

      let row = db.select().from(sectestRuns).where(eq(sectestRuns.id, started.run.id)).get();
      const deadline = Date.now() + 4_000;
      while (
        Date.now() < deadline &&
        (row?.status === "running" || getActiveSectestRun(projectId) !== undefined || existsSync(runDir))
      ) {
        await new Promise((r) => setTimeout(r, 50));
        row = db.select().from(sectestRuns).where(eq(sectestRuns.id, started.run.id)).get();
      }

      expect(row?.status).toBe("done");
      expect(row?.error).toBe("time budget used");
      expect(row?.endedAt).toBeTruthy();
      expect(getActiveSectestRun(projectId)).toBeUndefined();
      expect(existsSync(runDir)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${started.run.proxyPort}/`)).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${started.run.instancePort}/`)).rejects.toThrow();
    });

    it("rejects budgets exceeding upper bounds with status 400", async () => {
      for (const badBudget of [
        { maxRequests: 5001 },
        { maxSeconds: 3601 },
        { maxBytes: 200 * 1024 * 1024 + 1 },
      ]) {
        let caught: unknown;
        try {
          await startSecurityTestRuntime({ db, dataDir }, projectId, badBudget);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(SectestError);
        expect((caught as SectestError).status).toBe(400);
      }
    });
  });
});
