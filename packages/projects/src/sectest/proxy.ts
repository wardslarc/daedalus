/**
 * Scope-locked HTTP proxy for security tests (T6.9a, ADR 0028).
 * Listens on 127.0.0.1 (random port) and forwards ONLY to 127.0.0.1:<targetPort>.
 * Refuses (403, logged) any other scheme, host, port, IP encoding, userinfo,
 * CONNECT, or mismatched Host header. Never follows redirects, strips hop-by-hop
 * and Proxy-* headers, caps bodies at 1 MiB, enforces per-request timeout (15 s)
 * and run budgets (maxRequests, maxSeconds, maxBytes -> 429).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { redact } from "@daedalus/providers";

export const SECTEST_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const SECTEST_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const SECTEST_MAX_BUDGET_REQUESTS = 5000;
export const SECTEST_MAX_BUDGET_SECONDS = 3600;
export const SECTEST_MAX_BUDGET_BYTES = 200 * 1024 * 1024; // 200 MiB

export type TargetCheckResult =
  | { ok: true; path: string }
  | { ok: false; reason: string };

export type ProxyBudgets = {
  maxRequests: number;
  maxSeconds: number;
  maxBytes: number;
};

export type ProxyExchangeRecord = {
  seq: number;
  method: string;
  path: string;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  status: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  refusedReason: string | null;
  bytesCounted: number;
};

export type StartScopedProxyOptions = {
  targetPort: number;
  budgets: ProxyBudgets;
  onExchange: (exchange: ProxyExchangeRecord) => void | Promise<void>;
  onBudgetExhausted?: (reason: "maxRequests" | "maxSeconds" | "maxBytes") => void | Promise<void>;
  requestTimeoutMs?: number;
  now?: () => number;
};

export type ScopedProxyHandle = {
  port: number;
  stop: () => Promise<void>;
};

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
]);

/**
 * Pure scope check for incoming proxy requests.
 * Accepts only origin-form paths (`/…`, not `//…` or `/\…`) or exact
 * `http://127.0.0.1:<allowedPort>/…` with a matching `Host: 127.0.0.1:<allowedPort>`.
 */
export function checkTarget(
  requestTarget: string,
  hostHeader: string | undefined,
  allowedPort: number,
  method?: string,
): TargetCheckResult {
  if (method && method.toUpperCase() === "CONNECT") {
    return { ok: false, reason: "CONNECT method is refused" };
  }

  if (!Number.isInteger(allowedPort) || allowedPort < 1 || allowedPort > 65535) {
    return { ok: false, reason: "Invalid allowed port" };
  }

  if (typeof requestTarget !== "string" || requestTarget.length === 0) {
    return { ok: false, reason: "Empty request target" };
  }

  // Reject control characters, whitespace, or backslashes in request target
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f\\]/.test(requestTarget)) {
    return { ok: false, reason: "Invalid characters in request target" };
  }

  const expectedHost = `127.0.0.1:${allowedPort}`;
  if (typeof hostHeader !== "string" || hostHeader !== expectedHost) {
    return { ok: false, reason: `Host header must be ${expectedHost}` };
  }

  // Origin-form: /... (but never //... or /\...)
  if (requestTarget.startsWith("/")) {
    if (requestTarget.startsWith("//")) {
      return { ok: false, reason: "Protocol-relative target // is refused" };
    }
    return { ok: true, path: requestTarget };
  }

  // Absolute-form: must be exact http://127.0.0.1:<allowedPort>/...
  if (!requestTarget.startsWith("http://")) {
    return { ok: false, reason: "Only origin-form or http:// absolute-form is allowed" };
  }

  const afterScheme = requestTarget.slice("http://".length);
  const delimMatch = /[/?#]/.exec(afterScheme);
  const rawAuthority = delimMatch ? afterScheme.slice(0, delimMatch.index) : afterScheme;

  if (rawAuthority.includes("@")) {
    return { ok: false, reason: "Userinfo in target URL is refused" };
  }
  if (rawAuthority.includes("%")) {
    return { ok: false, reason: "Percent-encoded host in target URL is refused" };
  }
  if (rawAuthority !== expectedHost) {
    return { ok: false, reason: `Target authority must be ${expectedHost}` };
  }

  // Require a path starting with / (or empty after authority -> /)
  const rest = delimMatch ? afterScheme.slice(delimMatch.index) : "/";
  if (!rest.startsWith("/")) {
    return { ok: false, reason: "Absolute-form target must have a / path" };
  }

  let parsed: URL;
  try {
    parsed = new URL(requestTarget);
  } catch {
    return { ok: false, reason: "Malformed absolute-form URL" };
  }

  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== String(allowedPort) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.host !== expectedHost
  ) {
    return { ok: false, reason: `Parsed URL does not match ${expectedHost}` };
  }

  return { ok: true, path: `${parsed.pathname}${parsed.search}` };
}

export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (SENSITIVE_HEADERS.has(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    const joined = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
    out[key] = redact(joined);
  }
  return out;
}

export function redactAndCapBody(
  buf: Buffer,
  maxBytes: number = SECTEST_MAX_BODY_BYTES,
): { text: string; truncated: boolean } {
  if (buf.length === 0) return { text: "", truncated: false };
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  return { text: redact(slice.toString("utf8")), truncated };
}

function stripHopByHopAndProxyHeaders(
  rawHeaders: http.IncomingHttpHeaders,
  targetHost: string,
): Record<string, string | string[]> {
  const connectionTokens = new Set<string>();
  const connHeader = rawHeaders.connection;
  if (typeof connHeader === "string") {
    for (const part of connHeader.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }

  const out: Record<string, string | string[]> = {};
  for (const [rawKey, val] of Object.entries(rawHeaders)) {
    if (val === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (connectionTokens.has(key)) continue;
    if (key.startsWith("proxy-")) continue;
    if (key === "host") continue;
    out[rawKey] = val;
  }
  out.host = targetHost;
  return out;
}

function readCappedStream(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  destroyOnOverflow = true,
): Promise<{ ok: true; body: Buffer } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (result: { ok: true; body: Buffer } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        if (destroyOnOverflow) {
          if ("destroy" in stream && typeof stream.destroy === "function") {
            (stream as { destroy: () => void }).destroy();
          }
        } else if ("pause" in stream && typeof stream.pause === "function") {
          (stream as { pause: () => void }).pause();
        }
        finish({ ok: false, reason: `Body exceeded ${maxBytes} byte cap` });
        return;
      }
      chunks.push(buf);
    });

    stream.on("end", () => {
      finish({ ok: true, body: Buffer.concat(chunks) });
    });

    stream.on("error", (err: Error) => {
      finish({ ok: false, reason: err.message || "Stream read error" });
    });

    stream.on("close", () => {
      finish({ ok: false, reason: "Stream closed prematurely" });
    });
  });
}

export async function startScopedProxy(
  opts: StartScopedProxyOptions,
): Promise<ScopedProxyHandle> {
  const {
    targetPort,
    budgets,
    onExchange,
    onBudgetExhausted,
    requestTimeoutMs = SECTEST_DEFAULT_REQUEST_TIMEOUT_MS,
    now = Date.now,
  } = opts;

  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error(`Invalid targetPort: ${targetPort}`);
  }
  if (
    !Number.isFinite(budgets.maxRequests) ||
    budgets.maxRequests <= 0 ||
    budgets.maxRequests > SECTEST_MAX_BUDGET_REQUESTS ||
    !Number.isFinite(budgets.maxSeconds) ||
    budgets.maxSeconds <= 0 ||
    budgets.maxSeconds > SECTEST_MAX_BUDGET_SECONDS ||
    !Number.isFinite(budgets.maxBytes) ||
    budgets.maxBytes <= 0 ||
    budgets.maxBytes > SECTEST_MAX_BUDGET_BYTES
  ) {
    throw new Error(
      `Invalid proxy budgets: limits must be positive finite numbers within (${SECTEST_MAX_BUDGET_REQUESTS}, ${SECTEST_MAX_BUDGET_SECONDS}, ${SECTEST_MAX_BUDGET_BYTES})`,
    );
  }

  const startedAtMs = now();
  let seqCounter = 0;
  let requestsCount = 0;
  let bytesCount = 0;
  let budgetExhausted = false;
  let exhaustedTriggered = false;
  let stopped = false;
  let proxyPort = 0;
  let maxSecondsTimer: ReturnType<typeof setTimeout> | null = null;

  const triggerBudgetExhausted = (reason: "maxRequests" | "maxSeconds" | "maxBytes") => {
    budgetExhausted = true;
    if (!exhaustedTriggered) {
      exhaustedTriggered = true;
      if (onBudgetExhausted) {
        Promise.resolve(onBudgetExhausted(reason)).catch(() => undefined);
      }
    }
  };

  const emitExchange = async (record: Omit<ProxyExchangeRecord, "seq">) => {
    const seq = ++seqCounter;
    await Promise.resolve(onExchange({ ...record, seq })).catch(() => undefined);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawTarget = req.url ?? "/";
    const reqHeadersRedacted = redactHeaders(req.headers);

    const sendSimple = async (
      status: number,
      message: string,
      refusedReason: string,
      reqBodyBuf: Buffer | null = null,
      countedBytes = 0,
      closeAfterSend = false,
    ) => {
      const respBody = JSON.stringify({ error: message });
      const respHeaders: Record<string, string> = {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(respBody)),
      };
      if (closeAfterSend) {
        respHeaders.connection = "close";
      }
      await emitExchange({
        method,
        path: rawTarget,
        requestHeaders: reqHeadersRedacted,
        requestBody: reqBodyBuf ? redactAndCapBody(reqBodyBuf).text : null,
        status,
        responseHeaders: respHeaders,
        responseBody: respBody,
        refusedReason,
        bytesCounted: countedBytes,
      });
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(status, respHeaders);
        res.end(respBody, () => {
          if (closeAfterSend && !req.destroyed) {
            req.destroy();
          }
        });
      } else if (closeAfterSend && !req.destroyed) {
        req.destroy();
      }
    };

    if (stopped) {
      await sendSimple(503, "Proxy stopped", "Proxy stopped");
      return;
    }

    if (budgetExhausted) {
      await sendSimple(429, "Security test budget exhausted", "Budget exhausted");
      return;
    }

    const elapsedSeconds = (now() - startedAtMs) / 1000;
    if (elapsedSeconds >= budgets.maxSeconds) {
      triggerBudgetExhausted("maxSeconds");
      await sendSimple(429, "Security test time budget exhausted", "Budget exhausted: maxSeconds");
      return;
    }

    if (requestsCount >= budgets.maxRequests) {
      triggerBudgetExhausted("maxRequests");
      await sendSimple(429, "Security test request budget exhausted", "Budget exhausted: maxRequests");
      return;
    }

    requestsCount += 1;

    if (bytesCount >= budgets.maxBytes) {
      triggerBudgetExhausted("maxBytes");
      await sendSimple(429, "Security test byte budget exhausted", "Budget exhausted: maxBytes");
      return;
    }

    // For origin-form requests sent directly to the proxy's own 127.0.0.1:<proxyPort>,
    // normalize Host to 127.0.0.1:<targetPort> before scope checking; any other Host
    // (e.g., localhost, another port, evil.com) is passed as-is and refused by checkTarget.
    const proxyHost = `127.0.0.1:${proxyPort}`;
    const targetHost = `127.0.0.1:${targetPort}`;
    const isOriginForm = rawTarget.startsWith("/") && !rawTarget.startsWith("//") && !rawTarget.startsWith("/\\");
    const effectiveHost =
      isOriginForm && req.headers.host === proxyHost ? targetHost : req.headers.host;

    const targetCheck = checkTarget(rawTarget, effectiveHost, targetPort, method);
    if (!targetCheck.ok) {
      await sendSimple(403, "Forbidden target", targetCheck.reason);
      return;
    }

    const reqRead = await readCappedStream(req, SECTEST_MAX_BODY_BYTES, false);
    if (!reqRead.ok) {
      await sendSimple(413, "Request body too large", reqRead.reason, null, 0, true);
      return;
    }

    const reqBody = reqRead.body;
    if (bytesCount + reqBody.length > budgets.maxBytes) {
      bytesCount += reqBody.length;
      triggerBudgetExhausted("maxBytes");
      await sendSimple(
        429,
        "Security test byte budget exhausted",
        "Budget exhausted: maxBytes",
        reqBody,
        reqBody.length,
      );
      return;
    }

    const forwardHeaders = stripHopByHopAndProxyHeaders(req.headers, targetHost);
    delete forwardHeaders["content-length"];
    if (reqBody.length > 0) {
      forwardHeaders["content-length"] = String(reqBody.length);
    }

    await new Promise<void>((resolveDone) => {
      let finished = false;
      let responseStarted = false;
      const claim = (): boolean => {
        if (finished) return false;
        finished = true;
        return true;
      };

      const proxyReq = http.request(
        {
          host: "127.0.0.1",
          port: targetPort,
          method,
          path: targetCheck.path,
          headers: forwardHeaders,
        },
        async (proxyRes) => {
          if (finished) {
            proxyRes.resume();
            return;
          }
          responseStarted = true;
          const resRead = await readCappedStream(proxyRes, SECTEST_MAX_BODY_BYTES);
          if (!claim()) return;
          proxyReq.setTimeout(0);

          try {
            if (!resRead.ok) {
              bytesCount += reqBody.length;
              await sendSimple(
                502,
                "Response body exceeded 1 MiB cap",
                resRead.reason,
                reqBody,
                reqBody.length,
              );
              return;
            }

            const resBody = resRead.body;
            const totalExchangeBytes = reqBody.length + resBody.length;
            bytesCount += totalExchangeBytes;

            if (bytesCount > budgets.maxBytes) {
              triggerBudgetExhausted("maxBytes");
              await sendSimple(
                429,
                "Security test byte budget exhausted",
                "Budget exhausted: maxBytes",
                reqBody,
                totalExchangeBytes,
              );
              return;
            }

            const statusCode = proxyRes.statusCode ?? 502;
            const outHeaders: Record<string, string | string[]> = {};
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v === undefined) continue;
              const lower = k.toLowerCase();
              if (HOP_BY_HOP_HEADERS.has(lower)) continue;
              if (lower.startsWith("proxy-")) continue;
              if (lower === "content-length") continue;
              outHeaders[k] = v;
            }
            outHeaders["content-length"] = String(resBody.length);

            await emitExchange({
              method,
              path: targetCheck.path,
              requestHeaders: reqHeadersRedacted,
              requestBody: reqBody.length > 0 ? redactAndCapBody(reqBody).text : null,
              status: statusCode,
              responseHeaders: redactHeaders(outHeaders),
              responseBody: resBody.length > 0 ? redactAndCapBody(resBody).text : null,
              refusedReason: null,
              bytesCounted: totalExchangeBytes,
            });

            if (!res.headersSent && !res.destroyed) {
              res.writeHead(statusCode, outHeaders);
              res.end(resBody);
            }
          } finally {
            resolveDone();
          }
        },
      );

      proxyReq.setTimeout(requestTimeoutMs, async () => {
        if (!claim()) return;
        proxyReq.destroy();
        try {
          bytesCount += reqBody.length;
          await sendSimple(
            504,
            "Upstream request timed out",
            "Request timed out",
            reqBody,
            reqBody.length,
          );
        } finally {
          resolveDone();
        }
      });

      proxyReq.on("error", async (err) => {
        if (responseStarted || !claim()) return;
        proxyReq.setTimeout(0);
        try {
          bytesCount += reqBody.length;
          await sendSimple(
            502,
            "Upstream request failed",
            err.message || "Upstream error",
            reqBody,
            reqBody.length,
          );
        } finally {
          resolveDone();
        }
      });

      if (reqBody.length > 0) {
        proxyReq.write(reqBody);
      }
      proxyReq.end();
    });
  });

  server.on("connect", (req, clientSocket) => {
    if (stopped) {
      clientSocket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    if (budgetExhausted) {
      clientSocket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const elapsedSeconds = (now() - startedAtMs) / 1000;
    if (elapsedSeconds >= budgets.maxSeconds) {
      triggerBudgetExhausted("maxSeconds");
      clientSocket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    if (requestsCount >= budgets.maxRequests) {
      triggerBudgetExhausted("maxRequests");
      clientSocket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    requestsCount += 1;
    const reqHeadersRedacted = redactHeaders(req.headers);
    Promise.resolve(
      emitExchange({
        method: "CONNECT",
        path: req.url ?? "",
        requestHeaders: reqHeadersRedacted,
        requestBody: null,
        status: 403,
        responseHeaders: null,
        responseBody: null,
        refusedReason: "CONNECT method is refused",
        bytesCounted: 0,
      }),
    ).finally(() => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== "number") {
        reject(new Error("Failed to bind scoped proxy on 127.0.0.1"));
        return;
      }
      proxyPort = addr.port;
      const maxSecondsMs = Math.max(1, Math.ceil(budgets.maxSeconds * 1000));
      maxSecondsTimer = setTimeout(() => {
        maxSecondsTimer = null;
        if (!stopped) {
          triggerBudgetExhausted("maxSeconds");
        }
      }, maxSecondsMs);
      maxSecondsTimer.unref?.();
      resolve();
    });
  });

  return {
    port: proxyPort,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (maxSecondsTimer) {
        clearTimeout(maxSecondsTimer);
        maxSecondsTimer = null;
      }
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
