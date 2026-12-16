# 0028 — Security test runtime: throwaway instance, scope-locked proxy, Daedalus tools, proof replay

- **Status:** accepted · 2026-12-11
- **Context:** ADR 0013 set the shape of the optional security test (planner, workers, proof, retest, saved tests,
  localhost only) but not how it runs. Agents must reach only the throwaway instance, use only fixed non-destructive
  tools, and produce findings Daedalus can check without a model. T6.9 is too large for one task, so it is split into
  T6.9a (runtime), T6.9b (agents and findings) and T6.9c (confirmation, decisions, saved tests).
- **Decision:**
  - **Throwaway instance (T6.9a).** Started from the owner's UAT start command (ADR 0021) in a temporary detached
    worktree of the release head under `<dataDir>/sectest/<project>/<run>/`, so repo-local data files are copies. The
    app must listen on `127.0.0.1` at the port Daedalus gives it in `PORT` (and `HOST=127.0.0.1`); Daedalus picks a
    free random port, waits for it to answer (60 s), and refuses to start if the port answers before launch. Same
    scrubbed environment and process-group kill as UAT. One security-test run per project at a time. Killed, and its
    worktree removed, on stop, timeout, shutdown and startup recovery.
  - **Scope-locked proxy (T6.9a).** A Daedalus HTTP proxy on `127.0.0.1` (random port) forwards only to the
    instance's exact origin `http://127.0.0.1:<port>`. It refuses (403, logged) any other scheme, host or port —
    including `localhost`, `::1`, `0.0.0.0`, decimal/hex/octal IPv4 forms, other 127.x addresses, userinfo, and
    `CONNECT`. It never follows redirects (the 3xx goes back to the caller). Hop-by-hop and proxy headers are
    stripped; request and response bodies are capped (1 MiB). Every exchange is logged (redacted) with an id. Budgets
    per run: request count, wall time, and bytes; when one runs out the proxy answers 429 and the run ends.
  - **Daedalus tools (T6.9a).** Agents get tools only through a Daedalus MCP server (stdio, hand-written JSON-RPC
    subset: `initialize`, `tools/list`, `tools/call`; no new dependency) passed to the ACP session as its only
    `mcpServers` entry. Tools: `http_request` (method, path, headers, body → through the proxy; path must start with
    `/`; returns the exchange id, status, headers, capped body), `get_exchange` (by id), `list_routes` (from the
    release diff and Next/Express-style route files, read-only), `record_finding` (T6.9b). No shell, file write,
    browser or arbitrary URL tool. The tool process talks to the Daedalus server over a per-run token on a
    127.0.0.1 port, never to the network.
  - **Agent permissions (T6.9b).** Agent sessions use a new `tools-only` permission policy: every permission request
    from the agent's own tools is denied except `read`/`search` inside the run worktree (as ADR 0019); `fetch` and
    `execute` are always denied. Antigravity runs with `--sandbox` as today. Profile rules pick providers (Work: Claude
    only).
  - **Proof (T6.9b).** A finding is stored only with a proof: an ordered list of exchange ids from this run plus a
    matcher on the last response (status, and a header or body regex) that shows the problem. Daedalus replays the
    proof's requests itself against a fresh instance, with no model; it is stored as `reproduced` only if the matcher
    matches, else it is refused. Areas: auth and sessions; CSRF, Origin and WebSocket; injection and path traversal;
    secrets and data exposure; dependencies; profile-rule bypass.
  - **Confirmation, decisions, saved tests (T6.9c).** The other provider (Work: a second Claude session) retests each
    reproduced finding with the same tools; agreed → `confirmed`, else `plausible`. Findings flow into
    `gate_findings` (`check = "security-tests"`) with the outcomes of SPEC#Gate findings; they never pass or fail the
    gate alone except through those outcomes. When a finding's fix task is approved, its proof is saved as a security
    test (`security_tests`, ADR 0020) in proof form; the gate starts the throwaway instance and replays it with no
    model, and the test passes only when the matcher no longer matches.
  - **Owner in charge.** The owner starts every run after seeing the budgets and which providers it will use; runs
    can be stopped at any time.
- **Amended 2026-12-16** (review of T6.9b and T6.9c, checked with real Claude):
  - `tools-only` also allows once the four Daedalus MCP tools, matched on the adapter's `_meta.claudeCode` tool and server names,
    never on the title or kind. Sessions load no owner or repo Claude settings and start in `default` mode (ADR 0019).
  - Only providers with `enforcesPermissions` take part; otherwise Claude does every role, including the retest.
  - A proof whose stored (redacted) form doesn't reproduce is never saved as a security test; its finding stays open for the
    owner's retest and written reason. Confirmed high and critical findings otherwise accept only a fix task.
  - A saved proof passes only when its replay completed. Proxy errors, timeouts, aborted replays and matcher timeouts (regexes run
    in a worker with a 1 s limit) fail it. A shutdown ends the gate run as `error`.
  - Findings reach `gate_findings` only once their run has ended. A gate run during a security test reports `error`.
  - One failed area doesn't end the run. Every way a run ends stops its agents, instances and worktrees.
- **Consequences:** agents can reach only one origin, and only through Daedalus; anything they claim must replay
  without them. Apps that can't take their port from `PORT` can't be security-tested until they can. The proxy,
  instance and tool server are the security core and are tested on their own first (T6.9a) before any agent uses
  them.
