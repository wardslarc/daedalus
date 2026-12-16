"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { ProjectTabs } from "../../../../components/project-tabs";
import { postJson } from "../../../../csrf-fetch";
import type { PipelineStage, ProjectPipelineInfo } from "../../../../../src/services";

const STAGES: PipelineStage[] = [
  "Intake",
  "Spec",
  "Mock",
  "Plan",
  "Build",
  "Review",
  "Verify",
  "Ship",
];

const COLUMNS = [
  { id: "queued", label: "Queued" },
  { id: "running", label: "Running" },
  { id: "check-failed", label: "Check failed" },
  { id: "in-review", label: "In review" },
  { id: "done", label: "Done" },
] as const;

function PipelineContent() {
  const params = useParams();
  const id = (params?.id as string) ?? "";
  const searchParams = useSearchParams();

  const [data, setData] = useState<ProjectPipelineInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [busyAction, setBusyAction] = useState<{ code: string; kind: string } | null>(null);
  const [confirmingCode, setConfirmingCode] = useState<string | null>(null);
  const [selectedMilestone, setSelectedMilestone] = useState<string>("all");
  const [hashTask, setHashTask] = useState<string>("");

  const loadPipeline = useCallback(async () => {
    if (!id) return;
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/${id}/pipeline`, { cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `Failed to load pipeline: ${res.statusText}`);
      }
      const json: ProjectPipelineInfo = await res.json();
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error loading pipeline");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadPipeline();
  }, [loadPipeline]);

  useEffect(() => {
    const onSynced = () => {
      void loadPipeline();
    };
    window.addEventListener("daedalus:pipeline-synced", onSynced);
    return () => window.removeEventListener("daedalus:pipeline-synced", onSynced);
  }, [loadPipeline]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const readHash = () => {
      let next = "";
      if (window.location.hash.length > 1) {
        try {
          next = decodeURIComponent(window.location.hash.slice(1)).trim();
        } catch {
          next = window.location.hash.slice(1).trim();
        }
      }
      setHashTask(next);
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    window.addEventListener("popstate", readHash);
    return () => {
      window.removeEventListener("hashchange", readHash);
      window.removeEventListener("popstate", readHash);
    };
  }, [searchParams]);

  const queryTask = searchParams.get("task")?.trim() ?? "";
  const highlightedTaskCode = queryTask || hashTask || null;

  useEffect(() => {
    if (!highlightedTaskCode || !data || typeof document === "undefined") return;
    const el = document.querySelector(`[data-testid="task-card-${CSS.escape(highlightedTaskCode)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlightedTaskCode, data]);

  const handleSync = async () => {
    if (!id || isSyncing) return;
    try {
      setIsSyncing(true);
      setActionError(null);
      const res = await postJson(`/api/projects/${id}/pipeline/sync`);
      if (res.ok) {
        const json: ProjectPipelineInfo = await res.json();
        setData(json);
        setError(null);
      } else {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setActionError(body?.error || "Failed to sync PLAN.md");
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to sync PLAN.md");
    } finally {
      setIsSyncing(false);
    }
  };

  const runTaskAction = async (
    taskCode: string,
    kind: string,
    endpoint: string,
    fallbackMessage: string,
  ) => {
    if (!id || busyAction) return;
    try {
      setBusyAction({ code: taskCode, kind });
      setActionError(null);
      const res = await postJson(`/api/projects/${id}/tasks/${encodeURIComponent(taskCode)}/${endpoint}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setActionError(body?.error || fallbackMessage);
      } else {
        setConfirmingCode(null);
        await loadPipeline();
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : fallbackMessage);
    } finally {
      setBusyAction(null);
    }
  };

  const currentStageIndex = data ? STAGES.indexOf(data.stage) : -1;

  const displayedMilestone = useMemo(() => {
    if (!data || data.milestones.length === 0) return null;
    if (selectedMilestone !== "all") {
      return data.milestones.find((m) => m.code === selectedMilestone) ?? null;
    }
    // If "all" is selected, show active milestone if present, or the first milestone
    if (data.activeMilestone?.version) {
      const v = data.activeMilestone.version.toLowerCase();
      const matched = data.milestones.find(
        (m) => m.code.toLowerCase() === v || m.title.toLowerCase().includes(v),
      );
      if (matched) return matched;
    }
    return data.milestones[0] ?? null;
  }, [data, selectedMilestone]);

  const displayedTasks = useMemo(() => {
    if (!data) return [];
    if (selectedMilestone === "all") return data.tasks;
    return data.tasks.filter((t) => t.milestoneCode === selectedMilestone);
  }, [data, selectedMilestone]);

  return (
    <>
      <header className="main-header">
        <div className="header-title-group">
          <h1>Pipeline</h1>
          <p className="header-summary">
            {data ? (
              <>
                <span className="pipeline-project-name">{data.project.name}</span>
                {data.activeMilestone ? (
                  <>
                    {" · "}
                    <span className="pipeline-milestone-tag">{data.activeMilestone.version}</span>
                    {" · "}
                    <code className="pipeline-branch-tag">{data.activeMilestone.branch}</code>
                  </>
                ) : (
                  <>
                    {" · "}
                    <span>Milestone not started</span>
                  </>
                )}
              </>
            ) : (
              "This milestone's tasks, by status."
            )}
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={handleSync}
            disabled={isSyncing || loading}
          >
            {isSyncing ? "Syncing..." : "Sync PLAN.md"}
          </button>
        </div>
      </header>

      <ProjectTabs projectId={id} />

      {loading && !data && !error && (
        <div className="empty-state-panel">
          <p className="empty-state-text">Loading pipeline...</p>
        </div>
      )}

      {error && !data && (
        <div className="empty-state-panel">
          <p className="empty-state-text" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        </div>
      )}

      {data && (
        <div className="pipeline-container">
          {(actionError || error) && (
            <div className="pipeline-action-error" role="alert">
              <span>{actionError || error}</span>
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => {
                  setActionError(null);
                  setError(null);
                }}
              >
                Dismiss
              </button>
            </div>
          )}
          {/* 8-segment stage bar */}
          <div className="pipeline-stage-progress-card">
            <div className="pipeline-stage-progress-header">
              <span className="pipeline-stage-progress-title">Pipeline Stage</span>
              <span className="pipeline-stage-current-badge">{data.stage}</span>
            </div>
            <div
              className="stage-bar"
              role="progressbar"
              aria-valuenow={currentStageIndex + 1}
              aria-valuemin={1}
              aria-valuemax={8}
            >
              {STAGES.map((s, idx) => {
                let state = "todo";
                if (idx < currentStageIndex) state = "done";
                else if (idx === currentStageIndex) state = "current";
                return <div key={s} className={`stage-segment ${state}`} title={s} />;
              })}
            </div>
            <div className="pipeline-stage-labels">
              {STAGES.map((s, idx) => (
                <span
                  key={s}
                  className={`pipeline-stage-label ${
                    idx === currentStageIndex
                      ? "current"
                      : idx < currentStageIndex
                        ? "done"
                        : "todo"
                  }`}
                >
                  {s}
                </span>
              ))}
            </div>
          </div>

          {/* Milestone header bar */}
          {data.milestones.length > 0 && (
            <div className="pipeline-milestone-bar">
              {data.milestones.length > 1 && (
                <div className="pipeline-milestone-tabs" role="tablist" aria-label="Milestones">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedMilestone === "all"}
                    className={`pipeline-milestone-tab ${selectedMilestone === "all" ? "active" : ""}`}
                    onClick={() => setSelectedMilestone("all")}
                  >
                    All milestones
                  </button>
                  {data.milestones.map((m) => (
                    <button
                      key={m.code}
                      type="button"
                      role="tab"
                      aria-selected={selectedMilestone === m.code}
                      className={`pipeline-milestone-tab ${selectedMilestone === m.code ? "active" : ""}`}
                      onClick={() => setSelectedMilestone(m.code)}
                    >
                      {m.code}
                    </button>
                  ))}
                </div>
              )}

              {displayedMilestone && (
                <div className="pipeline-milestone-info">
                  <h2 className="pipeline-milestone-heading">{displayedMilestone.title}</h2>
                  {displayedMilestone.doneWhen.length > 0 && (
                    <div className="pipeline-done-when-section">
                      <span className="pipeline-done-when-label">Done when:</span>
                      <ul className="pipeline-done-when-list">
                        {displayedMilestone.doneWhen.map((item, idx) => (
                          <li key={idx} className="pipeline-done-when-item">
                            <span className="pipeline-done-when-check">✓</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 5-column Pipeline Board or Empty tasks state */}
          {data.tasks.length === 0 ? (
            <div className="pipeline-empty-tasks-card">
              <p className="pipeline-empty-tasks-text">
                No tasks in docs/PLAN.md yet ·{" "}
                <Link href={`/projects/${id}/chat`} className="pipeline-empty-chat-link">
                  Generate and approve a plan in Project chat
                </Link>
              </p>
            </div>
          ) : (
            <div className="pipeline-board" role="region" aria-label="Pipeline board">
              {COLUMNS.map((col) => {
                const colTasks = displayedTasks.filter((t) => t.status === col.id);
                return (
                  <div key={col.id} className="pipeline-column">
                    <div className="pipeline-column-header">
                      <h3 className="pipeline-column-title">{col.label} · {colTasks.length}</h3>
                    </div>
                    <div className="pipeline-column-cards">
                      {colTasks.map((task) => (
                        <div
                          key={task.id}
                          className={`pipeline-card ${highlightedTaskCode === task.code ? "pipeline-card-highlighted" : ""}`}
                          data-testid={`task-card-${task.code}`}
                          data-highlighted={highlightedTaskCode === task.code ? "true" : undefined}
                        >
                          <div className="pipeline-card-header">
                            <span className="pipeline-card-code">{task.code}</span>
                            {task.tag === "claude" && (
                              <span className="provider-badge provider-badge-claude">Claude</span>
                            )}
                            {task.tag === "gemini" && (
                              <span className="provider-badge provider-badge-gemini">Antigravity</span>
                            )}
                            {task.tag === "you" && (
                              <span className="provider-badge provider-badge-you">You</span>
                            )}
                          </div>

                          <h4 className="pipeline-card-title">{task.title}</h4>

                          {task.description && (
                            <p className="pipeline-card-desc">{task.description}</p>
                          )}

                          {task.linkedSpecSections && task.linkedSpecSections.length > 0 && (
                            <div className="pipeline-card-specs">
                              {task.linkedSpecSections.map((sec) => (
                                <span key={sec} className="spec-pill">
                                  [[SPEC#{sec}]]
                                </span>
                              ))}
                            </div>
                          )}

                          {task.checkCommand && (
                            <div className="pipeline-card-check">
                              <code>check: {task.checkCommand}</code>
                            </div>
                          )}

                          {(task.status === "check-failed" ||
                            (task.tag === "you" && task.status === "running")) &&
                            task.lastCheckOutput && (
                              <div className="pipeline-card-check-output">
                                <span className="pipeline-check-output-label">Check output</span>
                                <pre className="pipeline-check-output-text">{task.lastCheckOutput}</pre>
                              </div>
                            )}

                          {task.tag === "you" &&
                            task.status === "running" &&
                            task.worktreePath && (
                              <div
                                className="pipeline-card-worktree"
                                data-testid="task-worktree-path"
                              >
                                {task.worktreePath}
                              </div>
                            )}

                          {(task.branch || task.attempts > 0) && (
                            <div className="pipeline-card-footer">
                              {task.branch ? (
                                <code className="pipeline-card-branch">{task.branch}</code>
                              ) : (
                                <span />
                              )}
                              {task.attempts > 0 && (
                                <span className="pipeline-card-attempts">
                                  {task.attempts} {task.attempts === 1 ? "attempt" : "attempts"}
                                </span>
                              )}
                            </div>
                          )}

                          {task.status === "queued" && (
                            <div className="pipeline-card-actions">
                              {task.tag === "you" ? (
                                <button
                                  type="button"
                                  className="pipeline-run-btn"
                                  disabled={!task.runnable || busyAction !== null}
                                  title={task.disabledReason ?? "Start owner task"}
                                  onClick={() =>
                                    runTaskAction(
                                      task.code,
                                      "start-owner",
                                      "start-owner",
                                      `Failed to start task ${task.code}`,
                                    )
                                  }
                                >
                                  {busyAction?.code === task.code && busyAction.kind === "start-owner"
                                    ? "Starting..."
                                    : "Start"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="pipeline-run-btn"
                                  disabled={!task.runnable || busyAction !== null}
                                  title={task.disabledReason ?? "Run task"}
                                  onClick={() =>
                                    runTaskAction(
                                      task.code,
                                      "run",
                                      "run",
                                      `Failed to run task ${task.code}`,
                                    )
                                  }
                                >
                                  {busyAction?.code === task.code && busyAction.kind === "run"
                                    ? "Running..."
                                    : "Run"}
                                </button>
                              )}
                              {task.disabledReason && (
                                <span className="pipeline-card-disabled-reason">
                                  {task.disabledReason}
                                </span>
                              )}
                            </div>
                          )}

                          {task.status === "running" && task.tag !== "you" && (
                            <div className="pipeline-card-actions">
                              <Link href="/workshop" className="pipeline-workshop-link">
                                Workshop session →
                              </Link>
                            </div>
                          )}

                          {task.status === "running" && task.tag === "you" && (
                            <div className="pipeline-card-actions">
                              {confirmingCode === task.code ? (
                                <div className="pipeline-confirm-panel">
                                  <p className="pipeline-confirm-text">
                                    Uncommitted work in the task&apos;s folder is deleted.
                                  </p>
                                  <div className="pipeline-confirm-actions">
                                    <button
                                      type="button"
                                      className="btn-danger-sm"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        runTaskAction(
                                          task.code,
                                          "abandon",
                                          "requeue",
                                          `Failed to abandon task ${task.code}`,
                                        )
                                      }
                                    >
                                      {busyAction?.code === task.code && busyAction.kind === "abandon"
                                        ? "Abandoning..."
                                        : "Confirm Abandon"}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-secondary-sm"
                                      disabled={busyAction !== null}
                                      onClick={() => setConfirmingCode(null)}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="pipeline-run-btn"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      runTaskAction(
                                        task.code,
                                        "check-owner",
                                        "check-owner",
                                        `Failed to check task ${task.code}`,
                                      )
                                    }
                                  >
                                    {busyAction?.code === task.code && busyAction.kind === "check-owner"
                                      ? "Checking..."
                                      : "Run check"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-secondary-sm"
                                    disabled={busyAction !== null}
                                    onClick={() => setConfirmingCode(task.code)}
                                  >
                                    Abandon
                                  </button>
                                </>
                              )}
                            </div>
                          )}

                          {task.status === "check-failed" && (
                            <div className="pipeline-card-actions">
                              {confirmingCode === task.code ? (
                                <div className="pipeline-confirm-panel">
                                  <p className="pipeline-confirm-text">
                                    Uncommitted work in the task&apos;s folder is deleted.
                                  </p>
                                  <div className="pipeline-confirm-actions">
                                    <button
                                      type="button"
                                      className="btn-danger-sm"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        runTaskAction(
                                          task.code,
                                          "requeue",
                                          "requeue",
                                          `Failed to requeue task ${task.code}`,
                                        )
                                      }
                                    >
                                      {busyAction?.code === task.code && busyAction.kind === "requeue"
                                        ? "Requeuing..."
                                        : "Confirm Run again"}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-secondary-sm"
                                      disabled={busyAction !== null}
                                      onClick={() => setConfirmingCode(null)}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="pipeline-run-btn"
                                  disabled={busyAction !== null}
                                  onClick={() => setConfirmingCode(task.code)}
                                >
                                  Run again
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export default function PipelinePage() {
  return (
    <Suspense fallback={null}>
      <PipelineContent />
    </Suspense>
  );
}
