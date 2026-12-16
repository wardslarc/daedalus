"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ProvidersUsageResponse } from "../../../src/services";
import { postJson } from "../../csrf-fetch";

function clampPct(n: number | null | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function formatUnixSeconds(sec: number | null): string {
  if (sec === null) return "—";
  return new Date(sec * 1000).toLocaleString();
}

export default function ProvidersPage() {
  const [data, setData] = useState<ProvidersUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Claude weekly cap form
  const [capInput, setCapInput] = useState("");
  const [savingCap, setSavingCap] = useState(false);
  const [capFeedback, setCapFeedback] = useState<string | null>(null);

  // Antigravity manual quota form
  const [agPctInput, setAgPctInput] = useState("");
  const [agUsedUp, setAgUsedUp] = useState(false);
  const [savingAg, setSavingAg] = useState(false);
  const [agFeedback, setAgFeedback] = useState<string | null>(null);

  const syncFormFromData = useCallback((json: ProvidersUsageResponse) => {
    setCapInput(
      json.usage.claude.weeklyCapPct !== null ? String(json.usage.claude.weeklyCapPct) : "",
    );
    setAgPctInput(
      json.usage.antigravity.percentage !== null
        ? String(json.usage.antigravity.percentage)
        : "",
    );
    setAgUsedUp(json.usage.antigravity.usedUp);
  }, []);

  const loadProviders = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/providers", { cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `Failed to load providers (${res.status})`);
      }
      const json = (await res.json()) as ProvidersUsageResponse;
      setData(json);
      syncFormFromData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load providers");
    } finally {
      setLoading(false);
    }
  }, [syncFormFromData]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const handleSaveCap = async (e: FormEvent) => {
    e.preventDefault();
    setCapFeedback(null);
    const trimmed = capInput.trim();
    const nextCap = trimmed.length === 0 ? null : Number(trimmed);
    if (nextCap !== null && (!Number.isInteger(nextCap) || nextCap < 1 || nextCap > 100)) {
      setCapFeedback("Weekly cap must be an integer between 1 and 100, or blank.");
      return;
    }

    setSavingCap(true);
    try {
      const res = await postJson("/api/providers/usage", { claudeWeeklyCapPct: nextCap });
      const json = (await res.json().catch(() => null)) as
        | (ProvidersUsageResponse & { error?: string })
        | null;
      if (!res.ok || !json) {
        throw new Error(json?.error || `Failed to save cap (${res.status})`);
      }
      setData(json);
      syncFormFromData(json);
      setCapFeedback("Saved weekly cap.");
    } catch (err) {
      setCapFeedback(err instanceof Error ? err.message : "Failed to save weekly cap");
    } finally {
      setSavingCap(false);
    }
  };

  const handleSaveAg = async (e: FormEvent) => {
    e.preventDefault();
    setAgFeedback(null);
    const trimmed = agPctInput.trim();
    const nextPct = trimmed.length === 0 ? null : Number(trimmed);
    if (nextPct !== null && (!Number.isInteger(nextPct) || nextPct < 0 || nextPct > 100)) {
      setAgFeedback("Percentage must be an integer between 0 and 100, or blank.");
      return;
    }

    setSavingAg(true);
    try {
      const res = await postJson("/api/providers/usage", {
        antigravity: { percentage: nextPct, usedUp: agUsedUp },
      });
      const json = (await res.json().catch(() => null)) as
        | (ProvidersUsageResponse & { error?: string })
        | null;
      if (!res.ok || !json) {
        throw new Error(json?.error || `Failed to save Antigravity usage (${res.status})`);
      }
      setData(json);
      syncFormFromData(json);
      setAgFeedback("Saved Antigravity usage.");
    } catch (err) {
      setAgFeedback(err instanceof Error ? err.message : "Failed to save Antigravity usage");
    } finally {
      setSavingAg(false);
    }
  };

  const claudeReading = data?.usage.claude.reading ?? null;
  const fiveHourPct =
    claudeReading?.fiveHour !== null && claudeReading?.fiveHour !== undefined
      ? Math.round(claudeReading.fiveHour.utilization * 100)
      : null;
  const sevenDayPct =
    claudeReading?.sevenDay !== null && claudeReading?.sevenDay !== undefined
      ? Math.round(claudeReading.sevenDay.utilization * 100)
      : null;

  return (
    <>
      <header className="main-header">
        <div className="header-title-group">
          <h1>Providers &amp; usage</h1>
          <p className="header-summary">
            Pinned vs installed versions, permission checks, and weekly quota meters.
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-secondary-sm"
            onClick={() => void loadProviders()}
            disabled={loading}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </header>

      {error && (
        <div className="panel" role="alert">
          <p className="error-text">{error}</p>
        </div>
      )}

      {!error && loading && !data && (
        <div className="panel">
          <p className="muted-text">Loading providers and usage...</p>
        </div>
      )}

      {!error && data && (
        <div className="providers-sections">
          <section aria-label="Configured providers">
            <h2 className="providers-section-title">Providers</h2>
            <div className="providers-grid">
              {data.providers.map((p) => (
                <article
                  key={p.id}
                  className="panel provider-card"
                  data-testid={`provider-card-${p.id}`}
                >
                  <div className="provider-card-header">
                    <div>
                      <h3 className="provider-card-name">{p.id}</h3>
                      <span className="provider-card-kind">{p.kind.toUpperCase()}</span>
                    </div>
                    <div className="provider-card-badges">
                      <span className={`provider-status-badge status-${p.versionStatus}`}>
                        {p.versionStatus === "ok"
                          ? "Version ok"
                          : p.versionStatus === "mismatch"
                            ? "Version mismatch"
                            : "Version unknown"}
                      </span>
                      <span
                        className={`provider-perm-badge ${
                          p.enforcesPermissions ? "verified" : "unverified"
                        }`}
                      >
                        {p.enforcesPermissions
                          ? "Permissions verified"
                          : "Permissions unverified"}
                      </span>
                    </div>
                  </div>

                  <dl className="provider-meta-list">
                    <div className="provider-meta-row">
                      <dt>Pinned version</dt>
                      <dd>{p.pinnedVersion}</dd>
                    </div>
                    <div className="provider-meta-row">
                      <dt>Installed version</dt>
                      <dd>{p.installedVersion ?? "Unknown"}</dd>
                    </div>
                    <div className="provider-meta-row">
                      <dt>Roles</dt>
                      <dd>{p.roles.join(", ") || "—"}</dd>
                    </div>
                    <div className="provider-meta-row">
                      <dt>Allowed profiles</dt>
                      <dd>{p.allowedProfiles.join(", ") || "—"}</dd>
                    </div>
                    <div className="provider-meta-row">
                      <dt>Daedalus usage</dt>
                      <dd>{p.weeklyTokens.toLocaleString()} tokens this week · Daedalus sessions only</dd>
                    </div>
                  </dl>

                  {p.versionError && (
                    <p className="provider-version-error">{p.versionError}</p>
                  )}
                </article>
              ))}
            </div>
          </section>

          <section aria-label="Usage and quota meters" className="usage-grid">
            <article className="panel usage-card" data-testid="claude-usage-card">
              <div className="usage-card-header">
                <h2 className="providers-section-title">Claude usage &amp; limits</h2>
                <span className={`usage-state-badge state-${data.claudeLimit.status}`}>
                  {data.claudeLimit.status === "unknown"
                    ? "Unknown"
                    : data.claudeLimit.status === "ok"
                      ? "Allowed"
                      : data.claudeLimit.status === "warning"
                        ? "Warning"
                        : "Paused (limit)"}
                </span>
              </div>

              {claudeReading === null ? (
                <p className="muted-text">
                  Unknown — no ACP rate-limit reading yet. Readings arrive while Claude sessions run.
                </p>
              ) : (
                <div className="usage-meters">
                  <div className="usage-meter-row">
                    <div className="usage-meter-label">
                      <span>5-hour window</span>
                      <span>
                        {fiveHourPct !== null ? `${fiveHourPct}%` : "Unknown"} ·{" "}
                        {claudeReading.fiveHour?.status ?? "—"}
                      </span>
                    </div>
                    <div className="usage-bar-track">
                      <div
                        className="usage-bar-fill"
                        style={{ width: `${clampPct(fiveHourPct)}%` }}
                      />
                    </div>
                    <span className="usage-meter-sub">
                      Resets {formatUnixSeconds(claudeReading.fiveHour?.resetsAt ?? null)}
                    </span>
                  </div>

                  <div className="usage-meter-row">
                    <div className="usage-meter-label">
                      <span>7-day window</span>
                      <span>
                        {sevenDayPct !== null ? `${sevenDayPct}%` : "Unknown"} ·{" "}
                        {claudeReading.sevenDay?.status ?? "—"}
                      </span>
                    </div>
                    <div className="usage-bar-track">
                      <div
                        className="usage-bar-fill"
                        style={{ width: `${clampPct(sevenDayPct)}%` }}
                      />
                    </div>
                    <span className="usage-meter-sub">
                      Resets {formatUnixSeconds(claudeReading.sevenDay?.resetsAt ?? null)}
                    </span>
                  </div>

                  <p className="usage-timestamp">Read from ACP · {claudeReading.readAt}</p>
                </div>
              )}

              <form onSubmit={handleSaveCap} className="usage-form">
                <label htmlFor="claude-weekly-cap" className="usage-form-label">
                  Weekly cap (%)
                </label>
                <div className="usage-form-row">
                  <input
                    id="claude-weekly-cap"
                    aria-label="Claude weekly cap (%)"
                    type="number"
                    min={1}
                    max={100}
                    placeholder="No cap"
                    className="usage-input"
                    value={capInput}
                    onChange={(e) => setCapInput(e.target.value)}
                  />
                  <button type="submit" className="btn-primary-sm" disabled={savingCap}>
                    {savingCap ? "Saving..." : "Save cap"}
                  </button>
                </div>
                {capFeedback && <p className="usage-feedback">{capFeedback}</p>}
              </form>
            </article>

            <article className="panel usage-card" data-testid="antigravity-usage-card">
              <div className="usage-card-header">
                <h2 className="providers-section-title">Antigravity quota (manual)</h2>
                <span className={`usage-state-badge state-${data.antigravityQuota.status}`}>
                  {data.antigravityQuota.status === "unknown"
                    ? "Unknown"
                    : data.antigravityQuota.status === "used_up"
                      ? "Used up → Claude fallback"
                      : `${data.antigravityQuota.percentage}%`}
                </span>
              </div>

              <div className="usage-meters">
                <div className="usage-meter-row">
                  <div className="usage-meter-label">
                    <span>Weekly quota</span>
                    <span>
                      {data.usage.antigravity.percentage !== null
                        ? `${data.usage.antigravity.percentage}%`
                        : "Unknown"}
                    </span>
                  </div>
                  <div className="usage-bar-track">
                    <div
                      className="usage-bar-fill"
                      style={{ width: `${clampPct(data.usage.antigravity.percentage)}%` }}
                    />
                  </div>
                  <span className="usage-meter-sub">
                    {data.usage.antigravity.updatedAt
                      ? `Entered by you · updated ${data.usage.antigravity.updatedAt}`
                      : "Entered by you · not set yet"}
                  </span>
                </div>
              </div>

              <form onSubmit={handleSaveAg} className="usage-form">
                <label htmlFor="ag-manual-pct" className="usage-form-label">
                  Antigravity weekly quota (%)
                </label>
                <div className="usage-form-row">
                  <input
                    id="ag-manual-pct"
                    aria-label="Antigravity weekly quota (%)"
                    type="number"
                    min={0}
                    max={100}
                    placeholder="0-100"
                    className="usage-input"
                    value={agPctInput}
                    onChange={(e) => setAgPctInput(e.target.value)}
                  />
                </div>
                <label className="usage-checkbox-label">
                  <input
                    type="checkbox"
                    aria-label="Mark Antigravity used up"
                    checked={agUsedUp}
                    onChange={(e) => setAgUsedUp(e.target.checked)}
                  />
                  <span>Used up (route [gemini] tasks to Claude)</span>
                </label>
                <div className="usage-form-row">
                  <button type="submit" className="btn-primary-sm" disabled={savingAg}>
                    {savingAg ? "Saving..." : "Save Antigravity usage"}
                  </button>
                </div>
                {agFeedback && <p className="usage-feedback">{agFeedback}</p>}
              </form>
            </article>
          </section>
        </div>
      )}
    </>
  );
}
