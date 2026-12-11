import { Buffer } from "node:buffer";
import http from "node:http";
import process from "node:process";

const MAX_LINE_BYTES = 2 * 1024 * 1024; // 2 MiB

function parseArgs(argv) {
  let runId = null;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--run" && i + 1 < argv.length) {
      runId = argv[i + 1];
      i += 1;
    }
  }
  if (!runId || !/^[1-9]\d*$/.test(runId)) {
    return null;
  }
  return Number(runId);
}

const runId = parseArgs(process.argv);
const controlPortRaw = process.env.DAE_SECTEST_CONTROL_PORT ?? "";
const controlPort = /^[1-9]\d*$/.test(controlPortRaw) ? Number(controlPortRaw) : 0;
const token = process.env.DAE_SECTEST_TOKEN ?? "";

if (!runId || controlPort < 1 || controlPort > 65535 || !token) {
  process.stderr.write("Missing or invalid --run, DAE_SECTEST_CONTROL_PORT, or DAE_SECTEST_TOKEN\n");
  process.exit(1);
}

const TOOLS = [
  {
    name: "http_request",
    description: "Send an HTTP request to the throwaway target instance through Daedalus's scope-locked proxy.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["method", "path"],
      properties: {
        method: {
          type: "string",
          enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        },
        path: {
          type: "string",
          description: "Origin-form path starting with / (no //).",
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        body: {
          type: "string",
        },
      },
    },
  },
  {
    name: "get_exchange",
    description: "Fetch a logged HTTP exchange from this run by exchange id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "list_routes",
    description: "List discovered routes in the throwaway release worktree (read-only).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "record_finding",
    description:
      "Record a security finding with a deterministic proof (exchangeIds from this run + matcher on the last response). Daedalus replays the proof against a fresh instance with no model and stores it only if it reproduces.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["area", "severity", "title", "detail", "exchangeIds", "matcher"],
      properties: {
        area: {
          type: "string",
          enum: [
            "auth-sessions",
            "csrf-origin-ws",
            "injection-traversal",
            "secrets-exposure",
            "dependencies",
            "profile-bypass",
          ],
        },
        severity: {
          type: "string",
          enum: ["critical", "high", "medium", "low"],
        },
        title: { type: "string" },
        detail: { type: "string" },
        exchangeIds: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          minItems: 1,
          maxItems: 10,
        },
        matcher: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: {
            status: { type: "integer", minimum: 100, maximum: 599 },
            headerName: { type: "string" },
            headerRegex: { type: "string" },
            bodyRegex: { type: "string" },
          },
        },
      },
    },
  },
];

function writeJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function writeError(id, code, message) {
  writeJsonRpc({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function callControlEndpoint(toolName, args) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ arguments: args ?? {} }), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port: controlPort,
        method: "POST",
        path: `/sectest/runs/${runId}/tools/${encodeURIComponent(toolName)}`,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
          "x-sectest-token": token,
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= MAX_LINE_BYTES) {
            chunks.push(chunk);
          } else {
            res.destroy();
            reject(new Error("Control response exceeded maximum size"));
          }
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text);
            resolve({ status: res.statusCode ?? 500, body: parsed });
          } catch {
            reject(new Error(`Invalid JSON from control endpoint (${res.statusCode})`));
          }
        });
      },
    );
    req.setTimeout(20_000, () => {
      req.destroy(new Error("Control request timed out"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function handleMessage(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    writeError(null, -32700, "Parse error");
    return;
  }

  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    writeError(msg && typeof msg === "object" ? msg.id ?? null : null, -32600, "Invalid Request");
    return;
  }

  const id = msg.id;
  const isNotification = id === undefined;

  if (msg.method === "notifications/initialized") {
    return;
  }

  if (msg.method === "initialize") {
    if (isNotification) return;
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "daedalus-sectest-tools", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "tools/list") {
    if (isNotification) return;
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (msg.method === "tools/call") {
    if (isNotification) return;
    const params = msg.params;
    if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.name !== "string") {
      writeError(id, -32602, "Invalid params: tool name is required");
      return;
    }
    const toolName = params.name;
    if (
      toolName !== "http_request" &&
      toolName !== "get_exchange" &&
      toolName !== "list_routes" &&
      toolName !== "record_finding"
    ) {
      writeError(id, -32602, `Unknown tool: ${toolName}`);
      return;
    }

    try {
      const resp = await callControlEndpoint(toolName, params.arguments ?? {});
      if (resp.status === 400) {
        writeError(id, -32602, resp.body?.error ?? "Invalid tool arguments");
        return;
      }
      if (resp.status === 401 || resp.status === 403) {
        writeError(id, -32001, resp.body?.error ?? "Unauthorized");
        return;
      }
      if (resp.status >= 400) {
        writeError(id, -32000, resp.body?.error ?? `Tool call failed (${resp.status})`);
        return;
      }
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(resp.body.result) }],
          isError: false,
        },
      });
    } catch (err) {
      writeError(id, -32000, err instanceof Error ? err.message : String(err));
    }
    return;
  }

  if (!isNotification) {
    writeError(id, -32601, `Method not found: ${msg.method}`);
  }
}

let chunks = [];
let bufferedBytes = 0;
let droppingOversize = false;
let chain = Promise.resolve();

function enqueueLine(line) {
  chain = chain.then(() => handleMessage(line)).catch((err) => {
    writeError(null, -32603, err instanceof Error ? err.message : String(err));
  });
}

process.stdin.on("data", (chunk) => {
  let offset = 0;
  while (offset < chunk.length) {
    const nlIndex = chunk.indexOf(0x0a, offset);
    if (nlIndex === -1) {
      const remaining = chunk.subarray(offset);
      if (!droppingOversize) {
        if (bufferedBytes + remaining.length > MAX_LINE_BYTES) {
          droppingOversize = true;
          chunks = [];
          bufferedBytes = 0;
        } else {
          chunks.push(remaining);
          bufferedBytes += remaining.length;
        }
      }
      break;
    }

    const part = chunk.subarray(offset, nlIndex);
    offset = nlIndex + 1;

    if (droppingOversize || bufferedBytes + part.length > MAX_LINE_BYTES) {
      droppingOversize = false;
      chunks = [];
      bufferedBytes = 0;
      chain = chain.then(() => writeError(null, -32600, "Line exceeds maximum allowed length"));
      continue;
    }

    chunks.push(part);
    const full = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
    chunks = [];
    bufferedBytes = 0;
    if (full.trim().length > 0) {
      enqueueLine(full);
    }
  }
});

process.stdin.on("end", () => {
  chain.finally(() => process.exit(0));
});
