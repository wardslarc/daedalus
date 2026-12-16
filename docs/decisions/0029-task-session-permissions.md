# 0029 — Task session permissions, owner tasks and recovery

- **Status:** accepted · 2026-12-16
- **Context:** Since ADR 0019's amendment Claude really asks Daedalus for permission, so a runner task would wait for a click on
  every edit. Two other gaps stop daily use: a `[you]` task has no way to become `done`, so its milestone never reaches Verify;
  and a task that ends `check-failed`, or whose session or server died while it was `running`, has no way back, and a stuck
  `running` task keeps one of the two slots.
- **Decision:**
  - **`task-edits` policy.** The owner decided that a task session may edit files inside its own worktree without asking. Only
    the runner starts it, and only for a provider with `enforcesPermissions`. Daedalus answers an `edit` request itself with the
    allow-once option when every path it names is inside the worktree, with no symlink on the way and no hard link. Every other
    request goes to the owner: commands, fetches, other kinds, a missing path or option, and protected paths: `.git`, `.claude`,
    `.gemini`, `.agents`, `.mcp.json`, `.env*`, `AGENTS.md`, `CLAUDE.md` and `docs/`.
  - These sessions start without the owner's or the repo's Claude settings, which could allow commands on their own, and end when
    the mode leaves `default` or `plan`. The task prompt tells the agent to read `AGENTS.md`, since settings no longer load it.
  - Other providers keep `ask-owner` in the runner.
  - **Owner tasks.** Start makes the branch and worktree as for an agent task, with no session and no slot. The owner works there;
    "Run check" runs the frozen check in the worktree. A failure is shown and the task stays `running`; a pass commits and moves it
    to `in-review`, where it needs the same Review as any task. Its `implement` run has no provider.
  - **Recovery.** A run that dies after it started, and an agent task found `running` at startup, goes to `check-failed` through the
    state machine, with an inbox item. "Run again" on a `check-failed` task removes its worktree and branch after a confirmation
    and requeues it, with the last check output as notes for the next run.
- **Consequences:** The check runs code the agent wrote without a click, as its tests already did; it runs with the filtered
  environment but isn't sandboxed. Review still sees every edit before it reaches the release branch. "Run again" throws away
  uncommitted work in that worktree.
