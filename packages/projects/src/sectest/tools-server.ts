/**
 * Daedalus security test tools control server and validation (T6.9a, ADR 0028).
 * Hosts a 127.0.0.1 HTTP control endpoint authenticated by a per-run random
 * token (passed in env to tools-entry.mjs, never in argv). Validates tool
 * inputs strictly and forwards http_request calls through the run's proxy.
 */
import { timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq } from "drizzle-orm";
import type {
  DaedalusDb,
  SectestArea,
  SectestProof,
  SectestProofMatcher,
  SectestProofRequest,
} from "@daedalus/db";
import { SECTEST_AREAS, sectestExchanges, sectestFindings } from "@daedalus/db";
import {
  SECTEST_PROOF_MAX_REQUESTS,
  validateProofMatcher,
  type ReplayProofResult,
} from "./proof.js";
import { SECTEST_MAX_BODY_BYTES, redactAndCapBody, redactHeaders } from "./proxy.js";

export const ALLOWED_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

const ALLOWED_METHOD_SET = new Set<string>(ALLOWED_HTTP_METHODS);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PATH_LENGTH = 8192;

export type ValidatedHttpRequestArgs = {
  method: (typeof ALLOWED_HTTP_METHODS)[number];
  path: string;
  headers: Record<string, string>;
  body?: string;
};

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function getToolsEntryScriptPath(): string {
  return fileURLToPath(new URL("./tools-entry.mjs", import.meta.url));
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function validateHttpRequestArgs(
  args: unknown,
): ValidationResult<ValidatedHttpRequestArgs> {
  if (!isPlainObject(args)) {
    return { ok: false, error: "http_request arguments must be an object" };
  }

  for (const key of Object.keys(args)) {
    if (key !== "method" && key !== "path" && key !== "headers" && key !== "body") {
      return { ok: false, error: `Unknown argument: ${key}` };
    }
  }

  if (typeof args.method !== "string" || !ALLOWED_METHOD_SET.has(args.method)) {
    return {
      ok: false,
      error: `method must be one of: ${ALLOWED_HTTP_METHODS.join(", ")}`,
    };
  }

  if (typeof args.path !== "string" || args.path.length === 0 || args.path.length > MAX_PATH_LENGTH) {
    return { ok: false, error: "path must be a non-empty string" };
  }

  if (!args.path.startsWith("/")) {
    return { ok: false, error: "path must start with /" };
  }

  if (args.path.includes("//")) {
    return { ok: false, error: "path must not contain //" };
  }

  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f\\]/.test(args.path)) {
    return { ok: false, error: "path contains invalid characters" };
  }

  const cleanHeaders: Record<string, string> = {};
  if (args.headers !== undefined) {
    if (!isPlainObject(args.headers)) {
      return { ok: false, error: "headers must be a plain object of string values" };
    }
    for (const [k, v] of Object.entries(args.headers)) {
      if (!HEADER_NAME_RE.test(k)) {
        return { ok: false, error: `Invalid header name: ${k}` };
      }
      const lower = k.toLowerCase();
      if (lower === "host" || lower.startsWith("proxy-")) {
        return { ok: false, error: `Header ${k} is forbidden` };
      }
      if (typeof v !== "string") {
        return { ok: false, error: `Header ${k} value must be a string` };
      }
      if (/[\r\n\0]/.test(v)) {
        return { ok: false, error: `Header ${k} value contains invalid characters` };
      }
      cleanHeaders[k] = v;
    }
  }

  let body: string | undefined;
  if (args.body !== undefined) {
    if (typeof args.body !== "string") {
      return { ok: false, error: "body must be a string" };
    }
    if (Buffer.byteLength(args.body, "utf8") > SECTEST_MAX_BODY_BYTES) {
      return { ok: false, error: "body exceeds 1 MiB limit" };
    }
    body = args.body;
  }

  return {
    ok: true,
    value: {
      method: args.method as (typeof ALLOWED_HTTP_METHODS)[number],
      path: args.path,
      headers: cleanHeaders,
      ...(body !== undefined ? { body } : {}),
    },
  };
}

export function validateGetExchangeArgs(
  args: unknown,
): ValidationResult<{ id: number }> {
  if (!isPlainObject(args)) {
    return { ok: false, error: "get_exchange arguments must be an object" };
  }
  for (const key of Object.keys(args)) {
    if (key !== "id") {
      return { ok: false, error: `Unknown argument: ${key}` };
    }
  }
  if (typeof args.id !== "number" || !Number.isInteger(args.id) || args.id < 1) {
    return { ok: false, error: "id must be a positive integer" };
  }
  return { ok: true, value: { id: args.id } };
}

export function validateListRoutesArgs(
  args: unknown,
): ValidationResult<Record<string, never>> {
  if (args === undefined) return { ok: true, value: {} };
  if (!isPlainObject(args)) {
    return { ok: false, error: "list_routes arguments must be an object" };
  }
  const keys = Object.keys(args);
  if (keys.length > 0) {
    return { ok: false, error: `Unknown argument: ${keys[0]}` };
  }
  return { ok: true, value: {} };
}

const SECTEST_AREA_SET = new Set<string>(SECTEST_AREAS);
const SEVERITY_SET = new Set<string>(["critical", "high", "medium", "low"]);

export type ValidatedRecordFindingArgs = {
  area: SectestArea;
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  detail: string;
  exchangeIds: number[];
  matcher: SectestProofMatcher;
};

export function validateRecordFindingArgs(
  args: unknown,
): ValidationResult<ValidatedRecordFindingArgs> {
  if (!isPlainObject(args)) {
    return { ok: false, error: "record_finding arguments must be an object" };
  }
  const allowedKeys = new Set(["area", "severity", "title", "detail", "exchangeIds", "matcher"]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unknown argument: ${key}` };
    }
  }
  if (typeof args.area !== "string" || !SECTEST_AREA_SET.has(args.area)) {
    return { ok: false, error: `area must be one of: ${SECTEST_AREAS.join(", ")}` };
  }
  if (typeof args.severity !== "string" || !SEVERITY_SET.has(args.severity)) {
    return { ok: false, error: "severity must be one of: critical, high, medium, low" };
  }
  if (typeof args.title !== "string" || args.title.trim().length === 0 || args.title.length > 200) {
    return { ok: false, error: "title must be a non-empty string (max 200 chars)" };
  }
  if (
    typeof args.detail !== "string" ||
    args.detail.trim().length === 0 ||
    args.detail.length > 4000
  ) {
    return { ok: false, error: "detail must be a non-empty string (max 4000 chars)" };
  }
  if (
    !Array.isArray(args.exchangeIds) ||
    args.exchangeIds.length === 0 ||
    args.exchangeIds.length > SECTEST_PROOF_MAX_REQUESTS
  ) {
    return {
      ok: false,
      error: `exchangeIds must be a non-empty array of 1..${SECTEST_PROOF_MAX_REQUESTS} positive integer exchange IDs`,
    };
  }
  const exchangeIds: number[] = [];
  for (const id of args.exchangeIds) {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
      return { ok: false, error: "Every entry in exchangeIds must be a positive integer" };
    }
    exchangeIds.push(id);
  }
  const matcherCheck = validateProofMatcher(args.matcher);
  if (!matcherCheck.ok) {
    return matcherCheck;
  }

  return {
    ok: true,
    value: {
      area: args.area as SectestArea,
      severity: args.severity as "critical" | "high" | "medium" | "low",
      title: args.title.trim(),
      detail: args.detail.trim(),
      exchangeIds,
      matcher: matcherCheck.value,
    },
  };
}

export type DiscoveredRoute = {
  method?: string;
  path: string;
  file: string;
  kind: "nextjs-app" | "nextjs-pages-api" | "express";
};

export const SECTEST_LIST_ROUTES_MAX_DEPTH = 12;
export const SECTEST_LIST_ROUTES_MAX_FILE_BYTES = 256 * 1024;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".turbo",
]);

function isInsideRoot(candidateReal: string, rootReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidateReal.startsWith(prefix);
}

function walkFiles(
  dir: string,
  rootReal: string,
  out: string[],
  limit = 2000,
  depth = 0,
): void {
  if (depth > SECTEST_LIST_ROUTES_MAX_DEPTH || out.length >= limit || !existsSync(dir)) return;
  let dirReal: string;
  try {
    dirReal = realpathSync(dir);
  } catch {
    return;
  }
  if (!isInsideRoot(dirReal, rootReal)) return;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (depth + 1 > SECTEST_LIST_ROUTES_MAX_DEPTH) continue;
        const subReal = realpathSync(full);
        if (!isInsideRoot(subReal, rootReal)) continue;
        walkFiles(full, rootReal, out, limit, depth + 1);
      } else if (st.isFile()) {
        const fileReal = realpathSync(full);
        if (!isInsideRoot(fileReal, rootReal)) continue;
        out.push(full);
      }
    } catch {
      // ignore unreadable entries
    }
  }
}

export function discoverRoutes(worktreeDir: string): DiscoveredRoute[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(worktreeDir);
  } catch {
    return [];
  }

  const files: string[] = [];
  walkFiles(worktreeDir, rootReal, files);
  const routes: DiscoveredRoute[] = [];
  const expressRe =
    /\b(?:app|router)\.(get|post|put|patch|delete|options|all)\(\s*["'`]([^"'`]+)["'`]/gi;

  for (const fullPath of files) {
    const rel = relative(worktreeDir, fullPath).replace(/\\/g, "/");

    const appRouteMatch = /(?:^|\/)app(\/.*)?\/route\.(?:ts|tsx|js|jsx|mjs)$/.exec(rel);
    if (appRouteMatch) {
      const routePath = appRouteMatch[1] || "/";
      routes.push({ path: routePath, file: rel, kind: "nextjs-app" });
      continue;
    }

    const appPageMatch = /(?:^|\/)app(\/.*)?\/page\.(?:ts|tsx|js|jsx)$/.exec(rel);
    if (appPageMatch) {
      const pagePath = appPageMatch[1] || "/";
      routes.push({ method: "GET", path: pagePath, file: rel, kind: "nextjs-app" });
      continue;
    }

    const pagesApiMatch = /(?:^|\/)pages\/api(\/[^.]+)\.(?:ts|tsx|js|jsx|mjs)$/.exec(rel);
    if (pagesApiMatch) {
      let apiPath = `/api${pagesApiMatch[1]}`;
      if (apiPath.endsWith("/index")) apiPath = apiPath.slice(0, -"/index".length) || "/api";
      routes.push({ path: apiPath, file: rel, kind: "nextjs-pages-api" });
      continue;
    }

    if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(rel)) {
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > SECTEST_LIST_ROUTES_MAX_FILE_BYTES) {
          continue;
        }
        const fileReal = realpathSync(fullPath);
        if (!isInsideRoot(fileReal, rootReal)) {
          continue;
        }
        const content = readFileSync(fullPath, "utf8");
        let m: RegExpExecArray | null;
        expressRe.lastIndex = 0;
        while ((m = expressRe.exec(content)) !== null) {
          routes.push({
            method: m[1]!.toUpperCase(),
            path: m[2]!,
            file: rel,
            kind: "express",
          });
        }
      } catch {
        // ignore unreadable file
      }
    }
  }

  return routes.slice(0, 500);
}

export type RegisteredSectestRun = {
  runId: number;
  projectId?: number;
  releaseVersion?: string;
  token: string;
  proxyPort: number;
  worktreeDir: string;
  db: DaedalusDb;
  currentProvider?: string;
  replayProof?: (
    requests: readonly SectestProofRequest[],
    matcher: SectestProofMatcher,
  ) => Promise<ReplayProofResult>;
};

export type SectestControlServerHandle = {
  port: number;
  registerRun: (run: RegisteredSectestRun) => void;
  setRunProvider: (runId: number, providerId: string) => void;
  unregisterRun: (runId: number) => void;
  stop: () => Promise<void>;
};

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function sendHttpThroughProxy(
  proxyPort: number,
  reqArgs: ValidatedHttpRequestArgs,
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}> {
  return new Promise((resolve, reject) => {
    const bodyBuf = reqArgs.body !== undefined ? Buffer.from(reqArgs.body, "utf8") : null;
    const headers: Record<string, string> = {
      ...reqArgs.headers,
      host: `127.0.0.1:${proxyPort}`,
    };
    if (bodyBuf && bodyBuf.length > 0) {
      headers["content-length"] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: reqArgs.method,
        path: reqArgs.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          if (total < SECTEST_MAX_BODY_BYTES) {
            const remaining = SECTEST_MAX_BODY_BYTES - total;
            if (buf.length > remaining) {
              chunks.push(buf.subarray(0, remaining));
              truncated = true;
            } else {
              chunks.push(buf);
            }
          } else {
            truncated = true;
          }
          total += buf.length;
        });
        res.on("end", () => {
          const fullBuf = Buffer.concat(chunks);
          const capped = redactAndCapBody(fullBuf, SECTEST_MAX_BODY_BYTES);
          resolve({
            status: res.statusCode ?? 502,
            headers: redactHeaders(res.headers),
            body: capped.text,
            truncated: truncated || capped.truncated,
          });
        });
      },
    );

    req.setTimeout(20_000, () => {
      req.destroy(new Error("Proxy request timed out"));
    });
    req.on("error", reject);

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function readJsonBody(
  req: http.IncomingMessage,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      val: { ok: true; data: unknown } | { ok: false; status: number; error: string },
    ) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > CONTROL_MAX_BODY_BYTES) {
        req.destroy();
        finish({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        finish({ ok: true, data: JSON.parse(text) });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
    req.on("error", (err) => {
      finish({ ok: false, status: 400, error: err.message });
    });
  });
}

export async function startSectestControlServer(): Promise<SectestControlServerHandle> {
  const registeredRuns = new Map<number, RegisteredSectestRun>();
  // Keep raw replayable request specs per exchange id in memory for the duration of the run
  // (cleared on unregisterRun/stop) so proof replay can faithfully replay auth/cookie headers
  // while the DB exchange log stays redacted.
  const rawRequestsByRun = new Map<number, Map<number, SectestProofRequest>>();

  const server = http.createServer(async (req, res) => {
    const sendJson = (status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(status, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      }
    };

    if (req.method !== "POST") {
      sendJson(405, { error: "Method not allowed" });
      return;
    }

    const match =
      /^\/sectest\/runs\/([1-9]\d*)\/tools\/(http_request|get_exchange|list_routes|record_finding)$/.exec(
        req.url ?? "",
      );
    if (!match) {
      sendJson(404, { error: "Not found" });
      return;
    }

    const runId = Number(match[1]);
    const toolName = match[2]!;
    const run = registeredRuns.get(runId);

    const tokenHeader = req.headers["x-sectest-token"];
    const providedToken = typeof tokenHeader === "string" ? tokenHeader : "";
    if (!run || !providedToken || !constantTimeEquals(providedToken, run.token)) {
      sendJson(401, { error: "Unauthorized" });
      return;
    }

    const parsedBody = await readJsonBody(req);
    if (!parsedBody.ok) {
      sendJson(parsedBody.status, { error: parsedBody.error });
      return;
    }

    const argsObj = isPlainObject(parsedBody.data) ? parsedBody.data.arguments : undefined;

    if (toolName === "http_request") {
      const v = validateHttpRequestArgs(argsObj);
      if (!v.ok) {
        sendJson(400, { error: v.error });
        return;
      }
      try {
        const proxyResp = await sendHttpThroughProxy(run.proxyPort, v.value);
        const latest = run.db
          .select()
          .from(sectestExchanges)
          .where(eq(sectestExchanges.runId, run.runId))
          .orderBy(desc(sectestExchanges.seq))
          .limit(1)
          .get();

        if (latest) {
          let runMap = rawRequestsByRun.get(run.runId);
          if (!runMap) {
            runMap = new Map();
            rawRequestsByRun.set(run.runId, runMap);
          }
          runMap.set(latest.id, {
            method: v.value.method,
            path: v.value.path,
            ...(Object.keys(v.value.headers).length > 0 ? { headers: { ...v.value.headers } } : {}),
            ...(v.value.body !== undefined ? { body: v.value.body } : {}),
          });
        }

        sendJson(200, {
          ok: true,
          result: {
            exchangeId: latest?.id ?? null,
            seq: latest?.seq ?? null,
            status: proxyResp.status,
            headers: proxyResp.headers,
            body: proxyResp.body,
            truncated: proxyResp.truncated,
          },
        });
      } catch (err) {
        sendJson(502, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (toolName === "get_exchange") {
      const v = validateGetExchangeArgs(argsObj);
      if (!v.ok) {
        sendJson(400, { error: v.error });
        return;
      }
      const row = run.db
        .select()
        .from(sectestExchanges)
        .where(
          and(
            eq(sectestExchanges.runId, run.runId),
            eq(sectestExchanges.id, v.value.id),
          ),
        )
        .get();

      if (!row) {
        sendJson(404, { error: `Exchange ${v.value.id} not found for run ${run.runId}` });
        return;
      }

      sendJson(200, { ok: true, result: row });
      return;
    }

    if (toolName === "list_routes") {
      const v = validateListRoutesArgs(argsObj);
      if (!v.ok) {
        sendJson(400, { error: v.error });
        return;
      }
      const routes = discoverRoutes(run.worktreeDir);
      sendJson(200, { ok: true, result: { routes } });
      return;
    }

    if (toolName === "record_finding") {
      const v = validateRecordFindingArgs(argsObj);
      if (!v.ok) {
        sendJson(400, { error: v.error });
        return;
      }
      if (!run.replayProof || run.projectId === undefined || !run.releaseVersion) {
        sendJson(409, { error: "Proof replay is not configured for this run" });
        return;
      }

      const rawMap = rawRequestsByRun.get(run.runId);
      const replayRequests: SectestProofRequest[] = [];
      const storedRequests: SectestProofRequest[] = [];

      for (const exId of v.value.exchangeIds) {
        const row = run.db
          .select()
          .from(sectestExchanges)
          .where(and(eq(sectestExchanges.runId, run.runId), eq(sectestExchanges.id, exId)))
          .get();
        if (!row) {
          sendJson(400, { error: `Exchange ${exId} not found in run ${run.runId}` });
          return;
        }
        if (row.refusedReason !== null) {
          sendJson(400, {
            error: `Exchange ${exId} was refused by the proxy (${row.refusedReason}) and cannot be used as proof`,
          });
          return;
        }
        const rawReq = rawMap?.get(exId);
        if (rawReq) {
          replayRequests.push(rawReq);
        } else {
          replayRequests.push({
            method: row.method,
            path: row.path,
            ...(row.requestHeaders ? { headers: row.requestHeaders } : {}),
            ...(row.requestBody !== null ? { body: row.requestBody } : {}),
          });
        }
        // Stored proof uses redacted headers/body from the exchange row so secrets are never persisted.
        storedRequests.push({
          method: row.method,
          path: row.path,
          ...(row.requestHeaders ? { headers: row.requestHeaders } : {}),
          ...(row.requestBody !== null ? { body: row.requestBody } : {}),
        });
      }

      const replayResult = await run.replayProof(replayRequests, v.value.matcher);
      if (replayResult.aborted) {
        sendJson(409, {
          ok: false,
          stored: false,
          error: replayResult.reason || "Proof replay stopped before completion",
        });
        return;
      }
      if (replayResult.errored || !replayResult.reproduced) {
        sendJson(422, {
          ok: false,
          stored: false,
          error: replayResult.reason || "Proof did not reproduce against a fresh instance",
        });
        return;
      }

      const requestsIdentical =
        JSON.stringify(replayRequests) === JSON.stringify(storedRequests);
      let proofReplayable = requestsIdentical;
      if (!requestsIdentical) {
        const storedReplayResult = await run.replayProof(storedRequests, v.value.matcher);
        if (storedReplayResult.aborted) {
          sendJson(409, {
            ok: false,
            stored: false,
            error: storedReplayResult.reason || "Proof replay stopped before completion",
          });
          return;
        }
        proofReplayable = Boolean(storedReplayResult.reproduced && !storedReplayResult.errored);
      }

      const proof: SectestProof = {
        exchangeIds: v.value.exchangeIds,
        requests: storedRequests,
        matcher: v.value.matcher,
      };
      const inserted = run.db
        .insert(sectestFindings)
        .values({
          runId: run.runId,
          projectId: run.projectId,
          releaseVersion: run.releaseVersion,
          area: v.value.area,
          severity: v.value.severity,
          title: v.value.title,
          detail: v.value.detail,
          foundByProvider: run.currentProvider || "claude",
          status: "reproduced",
          proof,
          proofReplayable,
          replayedAt: new Date().toISOString(),
        })
        .returning()
        .get();

      sendJson(200, {
        ok: true,
        result: {
          stored: true,
          findingId: inserted.id,
          status: inserted.status,
          proofReplayable,
        },
      });
      return;
    }

    sendJson(404, { error: "Unknown tool" });
  });

  let port = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== "number") {
        reject(new Error("Failed to bind sectest control server on 127.0.0.1"));
        return;
      }
      port = addr.port;
      resolve();
    });
  });

  return {
    port,
    registerRun: (run) => {
      registeredRuns.set(run.runId, run);
      rawRequestsByRun.set(run.runId, new Map());
    },
    setRunProvider: (runId, providerId) => {
      const existing = registeredRuns.get(runId);
      if (existing) {
        existing.currentProvider = providerId;
      }
    },
    unregisterRun: (runId) => {
      registeredRuns.delete(runId);
      rawRequestsByRun.delete(runId);
    },
    stop: async () => {
      registeredRuns.clear();
      rawRequestsByRun.clear();
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
