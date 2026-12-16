/**
 * Deterministic security-finding proof validation and fresh-instance replay (T6.9b, ADR 0028).
 * Replays a finding's ordered HTTP requests against a fresh throwaway instance with no model
 * and checks the matcher on the final response.
 */
import http from "node:http";
import { Worker } from "node:worker_threads";
import type { SectestProofMatcher, SectestProofRequest } from "@daedalus/db";
import type { execGit } from "@daedalus/git";
import {
  startInstance,
  type InstancePortPicker,
  type InstancePortProbe,
  type InstanceProcessRunner,
  type InstanceUrlProbe,
} from "./instance.js";
import {
  SECTEST_DEFAULT_REQUEST_TIMEOUT_MS,
  SECTEST_MAX_BODY_BYTES,
  startScopedProxy,
} from "./proxy.js";

export const SECTEST_PROOF_MAX_REQUESTS = 10;
export const SECTEST_PROOF_MAX_REGEX_LEN = 256;
export const SECTEST_REGEX_TIMEOUT_MS = 1000;

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
// Reject obvious nested-quantifier ReDoS patterns like (a+)+, (.*)*, (\w+){2,}
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\d+,)/;

const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
try {
  const re = new RegExp(workerData.pattern);
  const matched = re.test(workerData.input);
  parentPort.postMessage({ ok: true, matched });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err && err.message ? String(err.message) : String(err),
  });
}
`;

function testRegexInWorker(
  pattern: string,
  input: string,
  timeoutMs: number = SECTEST_REGEX_TIMEOUT_MS,
): Promise<{ ok: true; matched: boolean } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(REGEX_WORKER_SOURCE, {
        eval: true,
        workerData: { pattern, input },
      });
    } catch (err) {
      resolve({
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const finish = (res: { ok: true; matched: boolean } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => undefined);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        reason: `Proof regex evaluation timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    worker.on("message", (msg: unknown) => {
      if (msg && typeof msg === "object" && (msg as { ok?: unknown }).ok === true) {
        finish({ ok: true, matched: Boolean((msg as { matched?: unknown }).matched) });
      } else {
        const errMsg =
          msg && typeof msg === "object" && typeof (msg as { error?: unknown }).error === "string"
            ? (msg as { error: string }).error
            : "Proof regex worker failed";
        finish({ ok: false, reason: errMsg });
      }
    });

    worker.on("error", (err) => {
      finish({ ok: false, reason: err.message || "Proof regex worker error" });
    });

    worker.on("exit", (code) => {
      if (!settled) {
        finish({ ok: false, reason: `Proof regex worker exited with code ${code}` });
      }
    });
  });
}

export type ProofValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function validateRegexPattern(pattern: unknown, label: string): ProofValidationResult<string> {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: `${label} must be a non-empty string` };
  }
  if (pattern.length > SECTEST_PROOF_MAX_REGEX_LEN) {
    return { ok: false, error: `${label} exceeds ${SECTEST_PROOF_MAX_REGEX_LEN} characters` };
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    return { ok: false, error: `${label} contains unsafe nested quantifiers` };
  }
  try {
    new RegExp(pattern);
  } catch {
    return { ok: false, error: `${label} is not a valid regular expression` };
  }
  return { ok: true, value: pattern };
}

export function validateProofMatcher(raw: unknown): ProofValidationResult<SectestProofMatcher> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "matcher must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(["status", "headerName", "headerRegex", "bodyRegex"]);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) {
      return { ok: false, error: `Unknown matcher field: ${k}` };
    }
  }

  const status = obj.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
    return { ok: false, error: "matcher.status must be an integer HTTP status (100-599)" };
  }

  let headerName: string | undefined;
  let headerRegex: string | undefined;
  if (obj.headerName !== undefined || obj.headerRegex !== undefined) {
    if (
      typeof obj.headerName !== "string" ||
      obj.headerName.length === 0 ||
      obj.headerName.length > 128 ||
      !HEADER_NAME_RE.test(obj.headerName)
    ) {
      return { ok: false, error: "matcher.headerName must be a valid HTTP header name" };
    }
    const r = validateRegexPattern(obj.headerRegex, "matcher.headerRegex");
    if (!r.ok) return r;
    headerName = obj.headerName.toLowerCase();
    headerRegex = r.value;
  }

  let bodyRegex: string | undefined;
  if (obj.bodyRegex !== undefined) {
    const r = validateRegexPattern(obj.bodyRegex, "matcher.bodyRegex");
    if (!r.ok) return r;
    bodyRegex = r.value;
  }

  if (!headerRegex && !bodyRegex) {
    return {
      ok: false,
      error: "matcher must specify headerName+headerRegex and/or bodyRegex",
    };
  }

  return {
    ok: true,
    value: {
      status,
      ...(headerName && headerRegex ? { headerName, headerRegex } : {}),
      ...(bodyRegex ? { bodyRegex } : {}),
    },
  };
}

export async function matchProofResponse(
  response: {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  },
  matcher: SectestProofMatcher,
  options?: { regexTimeoutMs?: number },
): Promise<{ matched: boolean; errored?: boolean; reason?: string }> {
  if (response.status !== matcher.status) {
    return {
      matched: false,
      reason: `Expected status ${matcher.status}, got ${response.status}`,
    };
  }

  const regexTimeoutMs = options?.regexTimeoutMs ?? SECTEST_REGEX_TIMEOUT_MS;

  if (matcher.headerName && matcher.headerRegex) {
    const targetName = matcher.headerName.toLowerCase();
    let headerVal: string | undefined;
    for (const [k, v] of Object.entries(response.headers)) {
      if (k.toLowerCase() === targetName && v !== undefined) {
        headerVal = Array.isArray(v) ? v.join(", ") : v;
        break;
      }
    }
    if (headerVal === undefined) {
      return {
        matched: false,
        reason: `Expected header '${matcher.headerName}' was missing`,
      };
    }
    const headerCheck = await testRegexInWorker(matcher.headerRegex, headerVal, regexTimeoutMs);
    if (!headerCheck.ok) {
      return {
        matched: false,
        errored: true,
        reason: headerCheck.reason,
      };
    }
    if (!headerCheck.matched) {
      return {
        matched: false,
        reason: `Header '${matcher.headerName}' did not match /${matcher.headerRegex}/`,
      };
    }
  }

  if (matcher.bodyRegex) {
    const bodyCheck = await testRegexInWorker(matcher.bodyRegex, response.body, regexTimeoutMs);
    if (!bodyCheck.ok) {
      return {
        matched: false,
        errored: true,
        reason: bodyCheck.reason,
      };
    }
    if (!bodyCheck.matched) {
      return {
        matched: false,
        reason: `Response body did not match /${matcher.bodyRegex}/`,
      };
    }
  }

  return { matched: true };
}

async function sendReplayRequest(
  proxyPort: number,
  reqSpec: SectestProofRequest,
  timeoutMs: number = SECTEST_DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const bodyBuf = reqSpec.body !== undefined ? Buffer.from(reqSpec.body, "utf8") : null;
    const headers: Record<string, string> = {};
    if (reqSpec.headers) {
      for (const [k, v] of Object.entries(reqSpec.headers)) {
        const lower = k.toLowerCase();
        if (lower === "host" || lower === "content-length" || lower.startsWith("proxy-")) continue;
        headers[k] = v;
      }
    }
    headers.host = `127.0.0.1:${proxyPort}`;
    if (bodyBuf && bodyBuf.length > 0) {
      headers["content-length"] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: reqSpec.method,
        path: reqSpec.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          if (total < SECTEST_MAX_BODY_BYTES) {
            const remaining = SECTEST_MAX_BODY_BYTES - total;
            chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
          }
          total += buf.length;
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 502,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Proof replay request timed out"));
    });
    req.on("error", reject);
    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export type ReplayProofOptions = {
  dataDir: string;
  projectId: number;
  runId: number;
  ownerKey?: string;
  repoPath: string;
  headSha: string;
  startCommand: string;
  requests: readonly SectestProofRequest[];
  matcher: SectestProofMatcher;
  startupTimeoutMs?: number;
  killGraceMs?: number;
  requestTimeoutMs?: number;
  execGit?: typeof execGit;
  portPicker?: InstancePortPicker;
  portProbe?: InstancePortProbe;
  urlProbe?: InstanceUrlProbe;
  processRunner?: InstanceProcessRunner;
  shouldAbort?: () => boolean;
};

export type ReplayProofResult = {
  reproduced: boolean;
  errored?: boolean;
  aborted?: boolean;
  lastStatus?: number;
  reason?: string;
};

export async function replayProofAgainstFreshInstance(
  opts: ReplayProofOptions,
): Promise<ReplayProofResult> {
  if (opts.requests.length === 0) {
    return { reproduced: false, errored: true, reason: "Proof has no requests to replay" };
  }
  if (opts.requests.length > SECTEST_PROOF_MAX_REQUESTS) {
    return {
      reproduced: false,
      errored: true,
      reason: `Proof exceeds maximum ${SECTEST_PROOF_MAX_REQUESTS} requests`,
    };
  }

  if (opts.shouldAbort?.()) {
    return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
  }

  const suffix = `proof-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let instance: Awaited<ReturnType<typeof startInstance>>;
  try {
    instance = await startInstance({
      dataDir: opts.dataDir,
      projectId: opts.projectId,
      runId: `${opts.runId}-${suffix}`,
      ...(opts.ownerKey !== undefined ? { ownerKey: opts.ownerKey } : {}),
      repoPath: opts.repoPath,
      headSha: opts.headSha,
      startCommand: opts.startCommand,
      startupTimeoutMs: opts.startupTimeoutMs,
      killGraceMs: opts.killGraceMs,
      execGit: opts.execGit,
      portPicker: opts.portPicker,
      portProbe: opts.portProbe,
      urlProbe: opts.urlProbe,
      processRunner: opts.processRunner,
      shouldAbort: opts.shouldAbort,
    });
  } catch (err) {
    if (opts.shouldAbort?.()) {
      return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
    }
    return {
      reproduced: false,
      errored: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  let proxy: Awaited<ReturnType<typeof startScopedProxy>> | null = null;
  try {
    const refusedReasons: string[] = [];
    proxy = await startScopedProxy({
      targetPort: instance.port,
      budgets: {
        maxRequests: Math.max(opts.requests.length + 2, 15),
        maxSeconds: 60,
        maxBytes: 20 * 1024 * 1024,
      },
      requestTimeoutMs: opts.requestTimeoutMs ?? SECTEST_DEFAULT_REQUEST_TIMEOUT_MS,
      onExchange: (exchange) => {
        if (exchange.refusedReason !== null) {
          refusedReasons.push(exchange.refusedReason);
        }
      },
    });

    let lastResponse: {
      status: number;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    } | null = null;

    for (const reqSpec of opts.requests) {
      if (opts.shouldAbort?.()) {
        return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
      }
      lastResponse = await sendReplayRequest(
        proxy.port,
        reqSpec,
        opts.requestTimeoutMs ?? SECTEST_DEFAULT_REQUEST_TIMEOUT_MS,
      );
      if (refusedReasons.length > 0) {
        return {
          reproduced: false,
          errored: true,
          lastStatus: lastResponse.status,
          reason: `Proof replay proxy/upstream error: ${refusedReasons[0]}`,
        };
      }
    }

    if (opts.shouldAbort?.()) {
      return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
    }

    if (refusedReasons.length > 0) {
      return {
        reproduced: false,
        errored: true,
        ...(lastResponse ? { lastStatus: lastResponse.status } : {}),
        reason: `Proof replay proxy/upstream error: ${refusedReasons[0]}`,
      };
    }

    if (!lastResponse) {
      return { reproduced: false, errored: true, reason: "No response received during proof replay" };
    }

    const match = await matchProofResponse(lastResponse, opts.matcher);
    if (opts.shouldAbort?.()) {
      return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
    }
    if (match.errored) {
      return {
        reproduced: false,
        errored: true,
        lastStatus: lastResponse.status,
        ...(match.reason ? { reason: match.reason } : {}),
      };
    }
    return {
      reproduced: match.matched,
      lastStatus: lastResponse.status,
      ...(match.reason ? { reason: match.reason } : {}),
    };
  } catch (err) {
    if (opts.shouldAbort?.()) {
      return { reproduced: false, aborted: true, reason: "Proof replay stopped" };
    }
    return {
      reproduced: false,
      errored: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (proxy) {
      try {
        await proxy.stop();
      } catch {
        // ignore
      }
    }
    try {
      await instance.stop();
    } catch {
      // ignore
    }
  }
}
