# 0026 — Change requests: server-state CRs, Claude impact, owner decisions, Ship block

- **Status:** accepted · 2026-12-11
- **Context:** ADR 0015 froze scope at Start milestone and said every change after that is a change request
  (CR). T6.4 already turns a UAT "change" fail into a blocking gate finding with outcome `change-request`,
  waiting for T6.7 (ADR 0021). ADR 0020 left the `change-request` outcome for gate findings to T6.7. This ADR
  fixes what T6.7 builds and what stays for later. Like approvals and gate findings (ADR 0017, 0018, 0020), CR
  decisions must not live in a file an agent can edit.
- **Decision:**
  - **Server state.** A `change_requests` table: project, number `n` (per project, unique, shown as `CR-<n>`),
    title, what, why, asked by, source (`chat` | `changes` | `uat` | `gate-finding`), release version it was
    captured against (null when no milestone was active), linked gate finding id, status, decision, reason,
    decided at, client approval (approved by, approved at), impact JSON, impact status, created at. Every
    write goes through the server; Daedalus never reads a CR back from the repo.
  - **The file.** After every change the server renders `docs/changes/CR-<n>.md` (who asked, what, why, date,
    impact, decision) into the project folder with the shaping doc writer (no symlinks, inside the repo),
    uncommitted, like `docs/INTAKE.md`. It is a readable record; editing it changes nothing.
  - **Capture.** From Project chat and the Change requests screen (a form: title, what, why, asked by). From a
    UAT "change" finding or any non-blocking gate finding: **Make change request** creates the CR from the
    finding (title and note copied), links them, and sets the finding's outcome to `change-request`. The
    finding is resolved when the CR is decided. A finding with outcome `change-request` and no CR is
    treated as open. Blocking findings other than UAT "change" ones still accept only `fix-task` (ADR 0020).
    The inbox screen is M8; the API takes `source` so it can capture from there later.
  - **Impact.** The owner clicks **Write impact**. Claude (every profile) runs in a fresh session in a
    temporary detached worktree of the release head (or the default branch when no milestone is active),
    with the cross-review read-only policy (ADR 0019: every write or exec request denied, reads only inside
    that worktree). It returns one JSON block: spec sections (`SPEC#...`), tasks by code with their status,
    mock screens, shipped versions touched, a rough count of new tasks, and a short summary. The server
    validates it (known keys, bounded lengths and counts; task codes and statuses are re-read from the
    database, not taken from the model) and stores it. A failed or invalid run leaves `impact_status = error`
    with the reason; the owner can run it again. One impact run per project at a time; runs are stopped and
    the worktree removed on Stop, shutdown and startup recovery, like cross-review.
  - **Decisions** (owner only, each once; a decided CR can't be decided again):
    - **Next milestone** (default): status `next`. The current release is untouched.
    - **Reject**: status `rejected`, reason required (trimmed, at least 10 characters).
    - **Into the current milestone**: status `accepted-current`. Refused with 409 when no milestone is active,
      when Verify has started for it (`activeMilestoneVerifyStartedAt` set), or when the CR was captured
      against another release. The owner then adds one or more **CR tasks**: the server creates frozen tasks
      in the active milestone, code `CR<n>-<k>`, tag `[claude]`, description from the owner, check command
      typed by the owner (required; agents never set it), the same way as fix tasks (ADR 0020). The CR is
      `applied` when it has at least one task and all its tasks are `done`.
    - **Client projects** need the client's approval for Next and Into current: approved by (1–200 chars)
      and approved on (date), stored with the decision. Reject needs no client approval.
  - **Open CR.** A CR aimed at the current release is open while its status is `new` (undecided) or
    `accepted-current` (not yet applied). A new CR is aimed at the release that was active when it was
    captured.
  - **Ship block.** The release gate gets a `change-requests` line: `fail` while any CR aimed at the active
    release is open, else `pass`. It blocks the gate like UAT and visual diff. A UAT `change-request` finding
    with no linked CR also blocks, as today.
  - **Screen.** `/projects/[id]/changes` replaces its empty state with the CR log: newest first, number,
    title, status, source, release, decided by/at, client approval, impact summary; a detail panel with the
    impact and the decision form; a **New change request** button. Project chat gets the same form as a
    dialog.
  - **Not in T6.7** (later tasks): applying a CR to SPEC.md through the spec interview with an approved diff;
    re-approving the mock when the UI changed and moving affected done tasks back to Build (needs the T5.2
    state machine); listing `next` CRs in the next milestone's Plan prompt; release notes listing CRs. Until
    then the owner edits SPEC.md by hand for an accepted CR.
- **Consequences:** Ship can't pass with an undecided change or an accepted one whose tasks aren't done. The
  CR trail is server state, so it is also a billing record for clients. Into-current is narrower than ADR
  0015 describes until the deferred parts land: it adds tasks but doesn't yet restart affected work or
  re-approve the mock, so the owner should prefer Next milestone for UI changes.
