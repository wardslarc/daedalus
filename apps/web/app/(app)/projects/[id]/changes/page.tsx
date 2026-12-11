"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { ProjectTabs } from "../../../../components/project-tabs";
import { postJson } from "../../../../csrf-fetch";
import type { ChangeRequestDecision, ChangeRequestWithTasks } from "@daedalus/projects";

export default function ChangeRequestsPage() {
  const params = useParams();
  const id = (params?.id as string) ?? "";

  const [items, setItems] = useState<ChangeRequestWithTasks[]>([]);
  const [profile, setProfile] = useState<string>("personal");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);

  // New CR modal / form state
  const [newOpen, setNewOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newWhat, setNewWhat] = useState("");
  const [newWhy, setNewWhy] = useState("");
  const [newAskedBy, setNewAskedBy] = useState("");
  const [creating, setCreating] = useState(false);

  // Impact run state
  const [impactStarting, setImpactStarting] = useState(false);

  // Decision form state
  const [decision, setDecision] = useState<ChangeRequestDecision>("next");
  const [decisionReason, setDecisionReason] = useState("");
  const [clientApprovedBy, setClientApprovedBy] = useState("");
  const [clientApprovedOn, setClientApprovedOn] = useState("");
  const [deciding, setDeciding] = useState(false);

  // CR task form state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskCheckCommand, setTaskCheckCommand] = useState("");
  const [addingTask, setAddingTask] = useState(false);

  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);

  const loadData = useCallback(
    async (showLoading = false) => {
      if (!id) return;
      try {
        if (showLoading) setLoading(true);
        setError(null);
        const [changesRes, chatRes] = await Promise.all([
          fetch(`/api/projects/${id}/changes`, { cache: "no-store" }),
          fetch(`/api/projects/${id}/chat`, { cache: "no-store" }),
        ]);
        if (!changesRes.ok) {
          const body = (await changesRes.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error || `Failed to load change requests: ${changesRes.statusText}`);
        }
        const changesData = (await changesRes.json()) as {
          changeRequests: ChangeRequestWithTasks[];
        };
        setItems(changesData.changeRequests);
        setSelectedNumber((prev) => {
          if (prev !== null && changesData.changeRequests.some((c) => c.number === prev)) {
            return prev;
          }
          return changesData.changeRequests[0]?.number ?? null;
        });

        if (chatRes.ok) {
          const chatData = (await chatRes.json()) as { project?: { profile?: string } };
          if (chatData.project?.profile) {
            setProfile(chatData.project.profile);
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Error loading change requests");
      } finally {
        if (showLoading) setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    loadData(true);
  }, [loadData]);

  // Poll while any impact analysis is running
  useEffect(() => {
    const anyRunning = items.some((c) => c.impactStatus === "running");
    if (anyRunning) {
      pollTimerRef.current = setTimeout(() => {
        loadData(false);
      }, 2000);
    } else if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [items, loadData]);

  const selected = items.find((c) => c.number === selectedNumber) ?? null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || creating) return;
    try {
      setCreating(true);
      setActionError(null);
      setActionSuccess(null);
      const res = await postJson(`/api/projects/${id}/changes`, {
        title: newTitle,
        what: newWhat,
        why: newWhy,
        askedBy: newAskedBy,
        source: "changes",
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        changeRequest?: ChangeRequestWithTasks;
      };
      if (!res.ok) {
        setActionError(body.error || "Failed to create change request.");
        return;
      }
      setNewOpen(false);
      setNewTitle("");
      setNewWhat("");
      setNewWhy("");
      setNewAskedBy("");
      if (body.changeRequest) {
        setSelectedNumber(body.changeRequest.number);
        setActionSuccess(`CR-${body.changeRequest.number} created.`);
      }
      await loadData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to create change request.");
    } finally {
      setCreating(false);
    }
  };

  const handleWriteImpact = async (crNumber: number) => {
    if (!id || impactStarting) return;
    try {
      setImpactStarting(true);
      setActionError(null);
      setActionSuccess(null);
      const res = await postJson(`/api/projects/${id}/changes/${crNumber}/impact`, {});
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(body.error || "Failed to start impact analysis.");
        return;
      }
      setActionSuccess(`Impact analysis started for CR-${crNumber}.`);
      await loadData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to start impact analysis.");
    } finally {
      setImpactStarting(false);
    }
  };

  const handleDecide = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !selected || deciding) return;
    try {
      setDeciding(true);
      setActionError(null);
      setActionSuccess(null);
      const res = await postJson(`/api/projects/${id}/changes/${selected.number}/decide`, {
        decision,
        reason: decisionReason || undefined,
        clientApprovedBy: clientApprovedBy || undefined,
        clientApprovedOn: clientApprovedOn || undefined,
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setActionError(body.error || "Failed to save decision.");
        return;
      }
      setDecisionReason("");
      setClientApprovedBy("");
      setClientApprovedOn("");
      setActionSuccess(`Decision saved for CR-${selected.number}.`);
      await loadData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to save decision.");
    } finally {
      setDeciding(false);
    }
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !selected || addingTask) return;
    try {
      setAddingTask(true);
      setActionError(null);
      setActionSuccess(null);
      const res = await postJson(`/api/projects/${id}/changes/${selected.number}/tasks`, {
        title: taskTitle,
        description: taskDescription,
        checkCommand: taskCheckCommand,
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        task?: { code: string };
      };
      if (!res.ok) {
        setActionError(body.error || "Failed to add CR task.");
        return;
      }
      setTaskTitle("");
      setTaskDescription("");
      setTaskCheckCommand("");
      setActionSuccess(
        body.task ? `Added CR task ${body.task.code}.` : "Added CR task.",
      );
      await loadData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to add CR task.");
    } finally {
      setAddingTask(false);
    }
  };

  return (
    <>
      <header className="main-header">
        <div className="header-title-group">
          <h1>Change requests</h1>
          <p className="header-summary">
            Changes asked for after a milestone started, and what you decided.
          </p>
        </div>
        <button
          type="button"
          className="btn-primary"
          onClick={() => setNewOpen((v) => !v)}
        >
          {newOpen ? "Close form" : "New change request"}
        </button>
      </header>

      <ProjectTabs projectId={id} />

      {actionError && (
        <div className="review-alert review-alert-error" role="alert">
          {actionError}
        </div>
      )}
      {actionSuccess && (
        <div className="review-alert review-alert-success" role="status">
          {actionSuccess}
        </div>
      )}

      {newOpen && (
        <section className="release-section" aria-label="New change request" style={{ marginBottom: "20px" }}>
          <div className="release-section-header">
            <h2>New change request</h2>
          </div>
          <form onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div>
              <label className="release-dialog-label" htmlFor="cr-new-title">
                Title
              </label>
              <input
                id="cr-new-title"
                type="text"
                className="release-dialog-input"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                required
                maxLength={200}
                disabled={creating}
              />
            </div>
            <div>
              <label className="release-dialog-label" htmlFor="cr-new-asked-by">
                Asked by
              </label>
              <input
                id="cr-new-asked-by"
                type="text"
                className="release-dialog-input"
                value={newAskedBy}
                onChange={(e) => setNewAskedBy(e.target.value)}
                required
                maxLength={200}
                disabled={creating}
              />
            </div>
            <div>
              <label className="release-dialog-label" htmlFor="cr-new-what">
                What changed
              </label>
              <textarea
                id="cr-new-what"
                className="release-dialog-input"
                rows={3}
                value={newWhat}
                onChange={(e) => setNewWhat(e.target.value)}
                required
                maxLength={5000}
                disabled={creating}
              />
            </div>
            <div>
              <label className="release-dialog-label" htmlFor="cr-new-why">
                Why (optional)
              </label>
              <textarea
                id="cr-new-why"
                className="release-dialog-input"
                rows={2}
                value={newWhy}
                onChange={(e) => setNewWhy(e.target.value)}
                maxLength={5000}
                disabled={creating}
              />
            </div>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => setNewOpen(false)}
                disabled={creating}
              >
                Cancel
              </button>
              <button type="submit" className="btn-primary-sm" disabled={creating}>
                {creating ? "Creating…" : "Create change request"}
              </button>
            </div>
          </form>
        </section>
      )}

      {loading ? (
        <div className="review-loading-panel">
          <p>Loading change requests…</p>
        </div>
      ) : error ? (
        <div className="review-error-panel" role="alert">
          <p>{error}</p>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state-panel">
          <p className="empty-state-text">
            No change requests yet. Use New change request to log one.
          </p>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(280px, 1fr) minmax(360px, 1.4fr)", gap: "20px", alignItems: "start" }}>
          {/* CR Log (newest first) */}
          <section className="release-section" aria-label="Change request log">
            <div className="release-section-header">
              <h2>CR log</h2>
              <span className="review-gate-ack-time">{items.length} total</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {items.map((cr) => {
                const isSelected = cr.number === selected?.number;
                return (
                  <button
                    key={cr.id}
                    type="button"
                    onClick={() => setSelectedNumber(cr.number)}
                    className="release-finding-card"
                    style={{
                      textAlign: "left",
                      cursor: "pointer",
                      borderColor: isSelected ? "var(--accent)" : undefined,
                    }}
                  >
                    <div className="release-finding-badges" style={{ marginBottom: "6px" }}>
                      <span className="finding-badge finding-check-badge">CR-{cr.number}</span>
                      <span className="finding-badge finding-state-badge">{cr.status}</span>
                      <span className="finding-badge finding-outcome-badge">{cr.source}</span>
                      {cr.releaseVersion && (
                        <span className="finding-badge">{cr.releaseVersion}</span>
                      )}
                    </div>
                    <div className="release-finding-title">{cr.title}</div>
                    <div className="release-finding-location" style={{ marginTop: "4px" }}>
                      Asked by {cr.askedBy}
                      {cr.decidedAt ? ` · Decided ${new Date(cr.decidedAt).toLocaleDateString()}` : ""}
                      {cr.clientApprovedBy ? ` · Client: ${cr.clientApprovedBy}` : ""}
                    </div>
                    {cr.impactStatus === "done" && cr.impact && (
                      <div className="release-finding-detail" style={{ marginTop: "6px" }}>
                        {cr.impact.summary}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Detail panel */}
          {selected && (
            <section className="release-section" aria-label={`CR-${selected.number} details`}>
              <div className="release-section-header">
                <h2>
                  CR-{selected.number}: {selected.title}
                </h2>
                <span className="finding-badge finding-state-badge">{selected.status}</span>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}>
                <div>
                  <strong>Asked by:</strong> {selected.askedBy} · <strong>Source:</strong> {selected.source} ·{" "}
                  <strong>Release:</strong> {selected.releaseVersion ?? "(none)"}
                </div>
                <div>
                  <strong>What:</strong>
                  <p style={{ whiteSpace: "pre-wrap", marginTop: "4px" }}>{selected.what}</p>
                </div>
                {selected.why && (
                  <div>
                    <strong>Why:</strong>
                    <p style={{ whiteSpace: "pre-wrap", marginTop: "4px" }}>{selected.why}</p>
                  </div>
                )}
              </div>

              {/* Impact Section */}
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: "14px", marginBottom: "16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                  <h3 style={{ margin: 0, fontSize: "0.95rem" }}>Impact</h3>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={impactStarting || selected.impactStatus === "running"}
                    onClick={() => handleWriteImpact(selected.number)}
                  >
                    {selected.impactStatus === "running"
                      ? "Analysing impact…"
                      : "Write impact"}
                  </button>
                </div>

                {selected.impactStatus === "error" && selected.impactError && (
                  <div className="review-alert review-alert-error" role="alert">
                    {selected.impactError}
                  </div>
                )}

                {selected.impactStatus === "done" && selected.impact ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "0.9rem" }}>
                    <p>{selected.impact.summary}</p>
                    <div>
                      <strong>Estimated new tasks:</strong> {selected.impact.estimatedNewTasks}
                    </div>
                    <div>
                      <strong>Spec sections:</strong>{" "}
                      {selected.impact.specSections.length > 0
                        ? selected.impact.specSections.join(", ")
                        : "(none)"}
                    </div>
                    <div>
                      <strong>Tasks:</strong>{" "}
                      {selected.impact.tasks.length > 0
                        ? selected.impact.tasks.map((t) => `${t.code} (${t.status})`).join(", ")
                        : "(none)"}
                    </div>
                    <div>
                      <strong>Mock screens:</strong>{" "}
                      {selected.impact.mockScreens.length > 0
                        ? selected.impact.mockScreens.join(", ")
                        : "(none)"}
                    </div>
                    <div>
                      <strong>Shipped versions:</strong>{" "}
                      {selected.impact.shippedVersions.length > 0
                        ? selected.impact.shippedVersions.join(", ")
                        : "(none)"}
                    </div>
                  </div>
                ) : selected.impactStatus === "running" ? (
                  <p className="review-muted-text">Claude is inspecting the worktree…</p>
                ) : selected.impactStatus === "none" ? (
                  <p className="review-muted-text">No impact analysis run yet.</p>
                ) : null}
              </div>

              {/* Decision Section */}
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: "14px", marginBottom: "16px" }}>
                <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>Decision</h3>
                {selected.decision ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.9rem" }}>
                    <div>
                      <strong>Decision:</strong> {selected.decision}
                      {selected.decidedAt
                        ? ` (${new Date(selected.decidedAt).toLocaleString()})`
                        : ""}
                    </div>
                    {selected.reason && (
                      <div>
                        <strong>Reason:</strong> {selected.reason}
                      </div>
                    )}
                    {selected.clientApprovedBy && (
                      <div>
                        <strong>Client approval:</strong> {selected.clientApprovedBy} on{" "}
                        {selected.clientApprovedAt}
                      </div>
                    )}
                  </div>
                ) : (
                  <form onSubmit={handleDecide} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input
                          type="radio"
                          name="cr-decision"
                          value="next"
                          checked={decision === "next"}
                          onChange={() => setDecision("next")}
                        />
                        Next milestone
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input
                          type="radio"
                          name="cr-decision"
                          value="into-current"
                          checked={decision === "into-current"}
                          onChange={() => setDecision("into-current")}
                        />
                        Into current milestone
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input
                          type="radio"
                          name="cr-decision"
                          value="reject"
                          checked={decision === "reject"}
                          onChange={() => setDecision("reject")}
                        />
                        Reject
                      </label>
                    </div>

                    <div>
                      <label className="release-dialog-label" htmlFor="cr-decision-reason">
                        Reason {decision === "reject" ? "(required, min 10 chars)" : "(optional)"}
                      </label>
                      <textarea
                        id="cr-decision-reason"
                        className="release-dialog-input"
                        rows={2}
                        value={decisionReason}
                        onChange={(e) => setDecisionReason(e.target.value)}
                        required={decision === "reject"}
                        disabled={deciding}
                      />
                    </div>

                    {profile === "client" && (decision === "next" || decision === "into-current") && (
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                        <div>
                          <label className="release-dialog-label" htmlFor="cr-client-by">
                            Client approved by
                          </label>
                          <input
                            id="cr-client-by"
                            type="text"
                            className="release-dialog-input"
                            value={clientApprovedBy}
                            onChange={(e) => setClientApprovedBy(e.target.value)}
                            required
                            disabled={deciding}
                          />
                        </div>
                        <div>
                          <label className="release-dialog-label" htmlFor="cr-client-on">
                            Client approved on
                          </label>
                          <input
                            id="cr-client-on"
                            type="date"
                            className="release-dialog-input"
                            value={clientApprovedOn}
                            onChange={(e) => setClientApprovedOn(e.target.value)}
                            required
                            disabled={deciding}
                          />
                        </div>
                      </div>
                    )}

                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <button type="submit" className="btn-primary-sm" disabled={deciding}>
                        {deciding ? "Saving…" : "Save decision"}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {/* CR Tasks Section */}
              {(selected.status === "accepted-current" ||
                selected.status === "applied" ||
                selected.tasks.length > 0) && (
                <div style={{ borderTop: "1px solid var(--border)", paddingTop: "14px" }}>
                  <h3 style={{ margin: "0 0 8px 0", fontSize: "0.95rem" }}>CR Tasks</h3>
                  {selected.tasks.length === 0 ? (
                    <p className="review-muted-text">
                      No CR tasks added yet. Add at least one task to apply this CR.
                    </p>
                  ) : (
                    <ul style={{ margin: "0 0 12px 18px", padding: 0 }}>
                      {selected.tasks.map((t) => (
                        <li key={t.id}>
                          <code>{t.code}</code> — {t.title} ({t.status})
                        </li>
                      ))}
                    </ul>
                  )}

                  {selected.status === "accepted-current" && (
                    <form onSubmit={handleAddTask} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      <div>
                        <label className="release-dialog-label" htmlFor="cr-task-title">
                          Task title
                        </label>
                        <input
                          id="cr-task-title"
                          type="text"
                          className="release-dialog-input"
                          value={taskTitle}
                          onChange={(e) => setTaskTitle(e.target.value)}
                          required
                          disabled={addingTask}
                        />
                      </div>
                      <div>
                        <label className="release-dialog-label" htmlFor="cr-task-desc">
                          Description
                        </label>
                        <textarea
                          id="cr-task-desc"
                          className="release-dialog-input"
                          rows={2}
                          value={taskDescription}
                          onChange={(e) => setTaskDescription(e.target.value)}
                          required
                          disabled={addingTask}
                        />
                      </div>
                      <div>
                        <label className="release-dialog-label" htmlFor="cr-task-check">
                          Check command (owner-typed)
                        </label>
                        <input
                          id="cr-task-check"
                          type="text"
                          className="release-dialog-input"
                          placeholder="e.g. pnpm test"
                          value={taskCheckCommand}
                          onChange={(e) => setTaskCheckCommand(e.target.value)}
                          required
                          disabled={addingTask}
                        />
                      </div>
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button type="submit" className="btn-primary-sm" disabled={addingTask}>
                          {addingTask ? "Adding…" : "Add CR task"}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </>
  );
}
