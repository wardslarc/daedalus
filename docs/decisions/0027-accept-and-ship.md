# 0027 — Accept and Ship: owner's click bound to a commit, merge + tag, push only to the recorded remote

- **Status:** accepted · 2026-12-11
- **Context:** T6.8 is the last step of a release (ADR 0014): after Verify passes, the owner accepts, and Ship merges
  the release branch into the default branch, tags it, and pushes or hands off by profile. This is the only place
  Daedalus writes to a remote. Agents work in worktrees that share the repo's `.git`, and the repo-config allowlist
  (ADR 0023) lets `remote.*.url` / `pushurl` through, so an agent could point `origin` somewhere else. Ship must not
  trust the repo's remote config, must never force, and must not leave a half-shipped state it can't explain.
- **Decision:**
  - **Server state.** A `releases` table: project, version, milestone code, status (`accepted`, `shipping`,
    `shipped`, `push-failed`, `handed-off`), accepted at, accepted head SHA, merge SHA, tag name, push target URL
    (credentials stripped), remote output (redacted, capped), merge request URL, error, shipped at. Unique per
    (project, version). One `shipping` row per project at a time (partial unique index).
  - **Accept release.** The owner's click sends the release head SHA they saw. Refused (409) unless
    `getReleaseGate` is `pass` on that same head right now (every gate line: automatic checks, findings, UAT, saved
    scripts, visual diff, change requests, ship checklist). Stores the row as `accepted`. Accept again is refused
    once a row exists for the version, unless its status is `accepted` and the head moved (then the old acceptance is
    void: Ship refuses, and the owner must accept the new head).
  - **Ship** (owner click, separate from Accept), all checks before any write:
    1. the release is `accepted`; the release branch head still equals the accepted SHA; `getReleaseGate` still
       `pass` on it;
    2. **remote**: Daedalus pushes to `projects.git_remote` (recorded at import), passed to `git push` as an explicit
       URL, never the name `origin`. If the repo's current `remote.origin.url` or any `remote.origin.pushurl` differs
       from it, Ship refuses (409, "The repo's origin was changed since import"). The host comes from
       `projects.git_host`: Personal and Client need `github`, Work needs `gitlab`; anything else is refused. A
       Personal or Client project with no recorded remote can ship **local only** when the request says so
       (merge and tag, no push); Work can't;
    3. **tag** `<version>` must not exist locally or on the remote (`ls-remote --tags`); 409 otherwise;
    4. **Personal / Client, remote freshness**: fetch the remote default branch into a temporary ref
       (`refs/daedalus/ship/<version>`, deleted afterwards); the local default branch must contain it (remote is an
       ancestor of local), else refuse "The remote default branch has commits you don't have; pull first."
  - **Personal / Client ship:** merge the **accepted SHA** (not the branch name) into the default branch with
    `--no-ff` and message "Release <version>", where it is checked out (refused if that checkout has uncommitted
    changes) or through a temporary worktree when it isn't (the Merge kit pattern, T2.9); a conflict aborts and
    refuses. Then an annotated tag `<version>` on the merge commit ("Release <version>"). Then one
    `git push --atomic --porcelain <url> <merge-sha>:refs/heads/<default> refs/tags/<version>:refs/tags/<version>`:
    no `--force`, no `+` refspec, no `--mirror` / `--all` / `--tags`. Success → `shipped`. Push failure → the local
    merge and tag stay, status `push-failed` with the redacted output; **Retry push** sends the same two refs again
    (never re-merges). Local only → `shipped` with no push.
  - **Work ship (GitLab merge request):** no local merge into the default branch and no tag (the MR merge on GitLab
    makes the real merge commit). Push the accepted SHA as `daedalus/release-<version>` to the recorded URL with
    push options `merge_request.create`, `merge_request.target=<default>`, `merge_request.title=Release <version>`,
    no force. The MR URL is taken from the remote's output only when its host equals the recorded remote's host.
    Status `handed-off`. The Kollab handoff checklist is already a gate line (ADR 0020).
  - **Git safety:** every call goes through `execGit` (argument arrays, no hooks, ADR 0022/0023), the owner's own
    credential helper or SSH agent (Daedalus stores no tokens), `GIT_TERMINAL_PROMPT=0`, a push timeout of 2 minutes.
    Remote output is redacted before it is stored or shown.
  - **After ship** (`shipped` or `handed-off`), in the same transaction as the status change, the project's active
    milestone is closed in `shaping_state` so the next Plan / Start milestone can run; the release row keeps the
    history. For Work, the next milestone needs the local default branch updated from GitLab after the MR merges
    (by hand until a later task adds it).
  - **UI:** the Release page shows **Accept release** (enabled only at `pass`), then **Ship** with what will happen
    for this profile (target URL, branch, tag, or MR), **Retry push** on `push-failed`, and the result (tag, merge
    SHA, MR link).
- **Consequences:** an agent can't redirect where a release goes, can't get a release shipped that the owner didn't
  accept on the exact commit, and nothing is force-pushed. A rejected push leaves a clear local state (merged and
  tagged, push pending) instead of a rollback. Release notes listing CRs and fetching main after a Work MR are later
  tasks.
