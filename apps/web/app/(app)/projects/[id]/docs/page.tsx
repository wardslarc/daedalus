"use client";

import { Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { ProjectTabs } from "../../../../components/project-tabs";
import type { ProjectDocsApiResponse } from "../../../../../src/services";
import type { ProjectDocEntry } from "@daedalus/projects";
import type {
  Backlink,
  DocsEdge,
  DocsNode,
  DocsWarning,
  HeadingNode,
} from "@daedalus/core/docs";

type DocsView = "document" | "graph" | "warnings";
type WarningFilter =
  | "all"
  | "broken-link"
  | "section-without-task"
  | "task-without-spec"
  | "task-older-than-doc";

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\-_]/g, "");
}

function normalizeHeadingKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function stripMd(value: string): string {
  return value.toLowerCase().endsWith(".md") ? value.slice(0, -3) : value;
}

type MdBlock =
  | { kind: "heading"; level: number; text: string; line: number }
  | { kind: "code"; lang: string; code: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

function parseMarkdownBlocks(text: string): MdBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const lang = (fenceMatch[2] ?? "").trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        const closeMatch = cur.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
          i++;
          break;
        }
        codeLines.push(cur);
        i++;
      }
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // ATX heading
    const headingMatch = line.match(/^\s{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = (headingMatch[2] ?? "").trim();
      blocks.push({ kind: "heading", level, text: headingText, line: i + 1 });
      i++;
      continue;
    }

    // Unordered or ordered list
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        const m = cur.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
        if (!m) break;
        items.push(m[1] ?? "");
        i++;
      }
      blocks.push({ kind: "list", items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      if (
        cur.trim().length === 0 ||
        /^\s{0,3}(`{3,}|~{3,})/.test(cur) ||
        /^\s{0,3}(#{1,6})(?:[ \t]+|$)/.test(cur) ||
        /^\s*([-*+]|\d+\.)\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
    } else {
      i++;
    }
  }

  return blocks;
}

function ProjectDocsContent() {
  const params = useParams();
  const id = (params?.id as string) ?? "";
  const searchParams = useSearchParams();

  const [data, setData] = useState<ProjectDocsApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fallbackDocPath, setFallbackDocPath] = useState<string | null>(null);
  const [warningFilter, setWarningFilter] = useState<WarningFilter>("all");

  const viewParam = searchParams.get("view");
  const view: DocsView =
    viewParam === "document" || viewParam === "graph" || viewParam === "warnings"
      ? viewParam
      : "document";
  const urlDocPath = searchParams.get("doc");
  const selectedDocPath = urlDocPath || fallbackDocPath;
  const selectedHeading = searchParams.get("heading") || null;
  const selectedTaskCode = searchParams.get("task") || "";

  const syncUrlParams = useCallback(
    (next: { view?: DocsView; doc?: string | null; heading?: string | null; task?: string }) => {
      if (typeof window === "undefined") return;
      const sp = new URLSearchParams(window.location.search);
      if (next.view) sp.set("view", next.view);
      if (next.doc !== undefined) {
        if (next.doc) sp.set("doc", next.doc);
        else sp.delete("doc");
      }
      if (next.heading !== undefined) {
        if (next.heading) sp.set("heading", next.heading);
        else sp.delete("heading");
      }
      if (next.task !== undefined) {
        if (next.task) sp.set("task", next.task);
        else sp.delete("task");
      }
      const qs = sp.toString();
      const target = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
      if (target !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState(null, "", target);
      }
    },
    [],
  );

  const loadDocs = useCallback(
    async (taskCode?: string) => {
      if (!id) return;
      setLoading(true);
      setError(null);
      try {
        const qs = taskCode ? `?task=${encodeURIComponent(taskCode)}` : "";
        const res = await fetch(`/api/projects/${id}/docs${qs}`, { cache: "no-store" });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error || `Failed to load docs (${res.status})`);
        }
        const json = (await res.json()) as ProjectDocsApiResponse;
        setData(json);
        setFallbackDocPath((prev) => {
          if (prev && json.docs.some((d) => d.path === prev || d.name === prev)) {
            const match = json.docs.find((d) => d.path === prev || d.name === prev);
            return match?.path ?? json.docs[0]?.path ?? null;
          }
          return json.docs[0]?.path ?? null;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load docs");
      } finally {
        setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    loadDocs(selectedTaskCode || undefined);
  }, [loadDocs, selectedTaskCode]);

  // Scroll to target heading when selectedDocPath or selectedHeading changes
  useEffect(() => {
    if (view !== "document" || !selectedHeading || typeof document === "undefined") return;
    const targetId = `doc-h-${slugifyHeading(selectedHeading)}`;
    const el = document.getElementById(targetId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [view, selectedDocPath, selectedHeading, data]);

  const docLookup = useMemo(() => {
    const byKey = new Map<string, ProjectDocEntry>();
    for (const d of data?.docs ?? []) {
      byKey.set(stripMd(d.path).toLowerCase(), d);
      byKey.set(stripMd(d.name).toLowerCase(), d);
      const base = d.path.split("/").pop() ?? d.path;
      byKey.set(stripMd(base).toLowerCase(), d);
    }
    return byKey;
  }, [data]);

  const resolveWikilinkTarget = useCallback(
    (docName: string, heading: string | null): { doc: ProjectDocEntry | null; headingFound: boolean } => {
      const key = stripMd(docName.trim().replaceAll("\\", "/")).toLowerCase();
      const targetDoc = docLookup.get(key) ?? null;
      if (!targetDoc) return { doc: null, headingFound: false };
      if (!heading) return { doc: targetDoc, headingFound: true };
      const normH = normalizeHeadingKey(heading);
      const headingFound = targetDoc.headings.some((h) => normalizeHeadingKey(h.text) === normH);
      return { doc: targetDoc, headingFound };
    },
    [docLookup],
  );

  const selectedDoc = useMemo(() => {
    if (!data || data.docs.length === 0) return null;
    return data.docs.find((d) => d.path === selectedDocPath || d.name === selectedDocPath) ?? data.docs[0] ?? null;
  }, [data, selectedDocPath]);

  const warningsByDocId = useMemo(() => {
    const map = new Map<string, DocsWarning[]>();
    if (!data) return map;
    for (const w of data.warnings) {
      const key =
        w.kind === "broken-link" && w.sourceKind === "doc"
          ? w.sourceId
          : w.kind === "section-without-task"
            ? w.docId
            : w.kind === "task-older-than-doc"
              ? w.docId
              : null;
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(w);
      map.set(key, list);
    }
    return map;
  }, [data]);

  const selectedDocBacklinks = useMemo(() => {
    if (!data || !selectedDoc) return { docLinks: [] as Backlink[], headingLinks: [] as { heading: string; links: Backlink[] }[] };
    const docLinks = data.backlinks.docs[selectedDoc.id] ?? [];
    const headingLinks: { heading: string; links: Backlink[] }[] = [];
    for (const node of data.nodes) {
      if (node.kind === "heading" && node.docId === selectedDoc.id) {
        const links = data.backlinks.headings[node.id] ?? [];
        if (links.length > 0) {
          headingLinks.push({ heading: node.text, links });
        }
      }
    }
    return { docLinks, headingLinks };
  }, [data, selectedDoc]);

  const openDoc = useCallback(
    (docPath: string, heading: string | null = null) => {
      setFallbackDocPath(docPath);
      syncUrlParams({ view: "document", doc: docPath, heading });
    },
    [syncUrlParams],
  );

  const handleSelectView = (nextView: DocsView) => {
    syncUrlParams({ view: nextView });
  };

  const handleSelectTaskScope = (taskCode: string) => {
    syncUrlParams({ task: taskCode });
  };

  const renderInline = useCallback(
    (text: string): ReactNode[] => {
      const parts: ReactNode[] = [];
      const tokenRe = /(\[\[[^\]\n]+\]\]|`[^`\n]+`)/g;
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      let keyIdx = 0;

      while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > lastIdx) {
          parts.push(text.slice(lastIdx, match.index));
        }
        const token = match[0]!;
        if (token.startsWith("`")) {
          parts.push(
            <code key={`code-${keyIdx++}`} className="docs-inline-code">
              {token.slice(1, -1)}
            </code>,
          );
        } else {
          const inner = token.slice(2, -2);
          const pipeIdx = inner.indexOf("|");
          const targetPart = (pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner).trim();
          const alias = pipeIdx !== -1 ? inner.slice(pipeIdx + 1).trim() : null;
          const hashIdx = targetPart.indexOf("#");
          const docName = (hashIdx !== -1 ? targetPart.slice(0, hashIdx) : targetPart).trim();
          const headingName = hashIdx !== -1 ? targetPart.slice(hashIdx + 1).trim() : null;
          const resolved = resolveWikilinkTarget(docName, headingName);
          const label = alias && alias.length > 0 ? alias : targetPart;

          if (resolved.doc && resolved.headingFound) {
            parts.push(
              <button
                key={`wl-${keyIdx++}`}
                type="button"
                className="docs-wikilink"
                onClick={() => openDoc(resolved.doc!.path, headingName)}
                title={`Open ${resolved.doc.path}${headingName ? `#${headingName}` : ""}`}
              >
                {`[[${label}]]`}
              </button>,
            );
          } else {
            parts.push(
              <span
                key={`wl-broken-${keyIdx++}`}
                className="docs-wikilink docs-wikilink-broken"
                title="Broken wikilink"
              >
                {`[[${label}]]`}
              </span>,
            );
          }
        }
        lastIdx = match.index + token.length;
      }

      if (lastIdx < text.length) {
        parts.push(text.slice(lastIdx));
      }
      return parts;
    },
    [openDoc, resolveWikilinkTarget],
  );

  const renderedBlocks = useMemo(() => {
    if (!selectedDoc) return [];
    return parseMarkdownBlocks(selectedDoc.text);
  }, [selectedDoc]);

  const filteredWarnings = useMemo(() => {
    if (!data) return [];
    if (warningFilter === "all") return data.warnings;
    return data.warnings.filter((w) => w.kind === warningFilter);
  }, [data, warningFilter]);

  // Graph layout computation (Docs -> Headings -> Tasks)
  const graphData = useMemo(() => {
    if (!data) return { nodes: [] as DocsNode[], edges: [] as DocsEdge[] };
    if (selectedTaskCode && data.taskSubgraph) {
      return {
        nodes: data.taskSubgraph.nodes,
        edges: data.taskSubgraph.edges,
      };
    }
    return {
      nodes: data.nodes,
      edges: data.edges,
    };
  }, [data, selectedTaskCode]);

  const graphLayout = useMemo(() => {
    const docNodes = graphData.nodes.filter((n) => n.kind === "doc");
    const headingNodes = graphData.nodes.filter((n): n is HeadingNode => n.kind === "heading");
    const taskNodes = graphData.nodes.filter((n) => n.kind === "task");

    const colX = { doc: 24, heading: 290, task: 590 };
    const nodeW = 220;
    const nodeH = 38;
    const rowGap = 14;

    const positions = new Map<string, { x: number; y: number; node: DocsNode }>();
    docNodes.forEach((n, idx) => {
      positions.set(n.id, { x: colX.doc, y: 24 + idx * (nodeH + rowGap), node: n });
    });
    headingNodes.forEach((n, idx) => {
      positions.set(n.id, { x: colX.heading, y: 24 + idx * (nodeH + rowGap), node: n });
    });
    taskNodes.forEach((n, idx) => {
      positions.set(n.id, { x: colX.task, y: 24 + idx * (nodeH + rowGap), node: n });
    });

    const maxRows = Math.max(docNodes.length, headingNodes.length, taskNodes.length, 1);
    const svgHeight = Math.max(220, 48 + maxRows * (nodeH + rowGap));
    const svgWidth = 840;

    return { positions, nodeW, nodeH, svgWidth, svgHeight };
  }, [graphData]);

  return (
    <>
      <header className="page-header">
        <div>
          <h1 className="page-title">Docs</h1>
          <p className="page-subtitle">
            {data ? `${data.project.name} · Read-only docs, backlinks, graph, and warnings` : "Read-only project docs"}
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn-secondary-sm"
            onClick={() => loadDocs(selectedTaskCode || undefined)}
            disabled={loading}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </header>

      <ProjectTabs projectId={id} />

      <div className="docs-toolbar">
        <div className="docs-view-tabs" role="tablist" aria-label="Docs views">
          <button
            type="button"
            role="tab"
            aria-selected={view === "document"}
            className={`docs-view-tab ${view === "document" ? "active" : ""}`}
            onClick={() => handleSelectView("document")}
          >
            Document
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "graph"}
            className={`docs-view-tab ${view === "graph" ? "active" : ""}`}
            onClick={() => handleSelectView("graph")}
          >
            Graph
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "warnings"}
            className={`docs-view-tab ${view === "warnings" ? "active" : ""}`}
            onClick={() => handleSelectView("warnings")}
          >
            Warnings ({data?.warnings.length ?? 0})
          </button>
        </div>

        {data && (
          <div className="docs-summary-pills">
            <span className="docs-summary-pill">{data.docs.length} docs</span>
            <span className="docs-summary-pill">{data.tasks.length} tasks</span>
            <span className={`docs-summary-pill ${data.warnings.length > 0 ? "has-warnings" : ""}`}>
              {data.warnings.length} warnings
            </span>
            {data.skipped.length > 0 && (
              <span className="docs-summary-pill has-warnings" data-testid="docs-skipped-pill">
                {data.skipped.length} skipped
              </span>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="panel" role="alert">
          <p className="error-text">{error}</p>
        </div>
      )}

      {!error && loading && !data && (
        <div className="panel">
          <p className="muted-text">Loading project docs...</p>
        </div>
      )}

      {!error && data && view === "document" && (
        <div className="docs-layout">
          <aside className="docs-sidebar panel" aria-label="Project documents">
            <h2 className="docs-panel-title">Documents</h2>
            {data.docs.length === 0 ? (
              <p className="muted-text">No markdown docs found in this repository.</p>
            ) : (
              <ul className="docs-file-list">
                {data.docs.map((doc) => {
                  const isSelected = selectedDoc?.path === doc.path;
                  const docWarnings = warningsByDocId.get(doc.id)?.length ?? 0;
                  return (
                    <li key={doc.path}>
                      <button
                        type="button"
                        className={`docs-file-btn ${isSelected ? "active" : ""}`}
                        onClick={() => openDoc(doc.path, null)}
                        aria-current={isSelected ? "true" : undefined}
                      >
                        <span className="docs-file-name">{doc.name}</span>
                        <span className="docs-file-meta">
                          <span className="docs-file-path">{doc.path}</span>
                          {docWarnings > 0 && (
                            <span className="docs-warning-count" title={`${docWarnings} warning(s)`}>
                              {docWarnings}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {data.skipped.length > 0 && (
              <div className="docs-skipped-section" data-testid="docs-skipped-list">
                <h2 className="docs-panel-title docs-panel-title-spaced">Skipped files</h2>
                <ul className="docs-skipped-list">
                  {data.skipped.map((item) => (
                    <li key={`${item.reason}:${item.path}`} className="docs-skipped-item">
                      <span className={`docs-warning-badge reason-${item.reason}`}>
                        {item.reason}
                      </span>
                      <span className="docs-skipped-path">{item.path}</span>
                      <span className="docs-skipped-detail">{item.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </aside>

          <section className="docs-viewer panel" aria-label="Document content">
            {!selectedDoc ? (
              <p className="muted-text">Select a document to view.</p>
            ) : (
              <>
                <div className="docs-viewer-header">
                  <div>
                    <h2 className="docs-viewer-title">{selectedDoc.path}</h2>
                    {selectedDoc.updatedAt && (
                      <span className="docs-viewer-updated">Updated {selectedDoc.updatedAt}</span>
                    )}
                  </div>
                </div>
                <article className="docs-markdown">
                  {renderedBlocks.map((block, idx) => {
                    if (block.kind === "heading") {
                      const anchorId = `doc-h-${slugifyHeading(block.text)}`;
                      const isHighlighted =
                        selectedHeading !== null &&
                        normalizeHeadingKey(selectedHeading) === normalizeHeadingKey(block.text);
                      const cls = `docs-md-h${Math.min(block.level, 4)} ${isHighlighted ? "docs-heading-highlight" : ""}`;
                      if (block.level === 1) {
                        return (
                          <h1 key={idx} id={anchorId} className={cls}>
                            {renderInline(block.text)}
                          </h1>
                        );
                      }
                      if (block.level === 2) {
                        return (
                          <h2 key={idx} id={anchorId} className={cls}>
                            {renderInline(block.text)}
                          </h2>
                        );
                      }
                      if (block.level === 3) {
                        return (
                          <h3 key={idx} id={anchorId} className={cls}>
                            {renderInline(block.text)}
                          </h3>
                        );
                      }
                      return (
                        <h4 key={idx} id={anchorId} className={cls}>
                          {renderInline(block.text)}
                        </h4>
                      );
                    }
                    if (block.kind === "code") {
                      return (
                        <pre key={idx} className="docs-md-pre">
                          <code>{block.code}</code>
                        </pre>
                      );
                    }
                    if (block.kind === "list") {
                      return (
                        <ul key={idx} className="docs-md-list">
                          {block.items.map((item, itemIdx) => (
                            <li key={itemIdx}>{renderInline(item)}</li>
                          ))}
                        </ul>
                      );
                    }
                    return (
                      <p key={idx} className="docs-md-p">
                        {renderInline(block.text)}
                      </p>
                    );
                  })}
                </article>
              </>
            )}
          </section>

          <aside className="docs-inspector panel" aria-label="Backlinks and warnings">
            <h2 className="docs-panel-title">Backlinks</h2>
            {!selectedDoc ||
            (selectedDocBacklinks.docLinks.length === 0 &&
              selectedDocBacklinks.headingLinks.length === 0) ? (
              <p className="muted-text">No backlinks point to this document yet.</p>
            ) : (
              <div className="docs-backlinks-list">
                {selectedDocBacklinks.docLinks.length > 0 && (
                  <div className="docs-backlink-group">
                    <h3 className="docs-backlink-heading">Document</h3>
                    <ul>
                      {selectedDocBacklinks.docLinks.map((bl, idx) => {
                        const targetDoc =
                          bl.sourceKind === "doc"
                            ? data.docs.find((d) => d.id === bl.sourceId)
                            : null;
                        return (
                          <li key={`dbl-${idx}`} className="docs-backlink-item">
                            <span className={`docs-source-kind kind-${bl.sourceKind}`}>
                              {bl.sourceKind}
                            </span>
                            {targetDoc ? (
                              <button
                                type="button"
                                className="docs-backlink-btn"
                                onClick={() => openDoc(targetDoc.path, null)}
                              >
                                {bl.source}
                              </button>
                            ) : (
                              <span>{bl.source}</span>
                            )}
                            {bl.line !== null && (
                              <span className="docs-backlink-line">:{bl.line}</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {selectedDocBacklinks.headingLinks.map((group) => (
                  <div key={group.heading} className="docs-backlink-group">
                    <h3 className="docs-backlink-heading">#{group.heading}</h3>
                    <ul>
                      {group.links.map((bl, idx) => {
                        const targetDoc =
                          bl.sourceKind === "doc"
                            ? data.docs.find((d) => d.id === bl.sourceId)
                            : null;
                        return (
                          <li key={`hbl-${idx}`} className="docs-backlink-item">
                            <span className={`docs-source-kind kind-${bl.sourceKind}`}>
                              {bl.sourceKind}
                            </span>
                            {targetDoc ? (
                              <button
                                type="button"
                                className="docs-backlink-btn"
                                onClick={() => openDoc(targetDoc.path, null)}
                              >
                                {bl.source}
                              </button>
                            ) : (
                              <span>{bl.source}</span>
                            )}
                            {bl.line !== null && (
                              <span className="docs-backlink-line">:{bl.line}</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}

            <h2 className="docs-panel-title docs-panel-title-spaced">Warnings</h2>
            {data.warnings.length === 0 ? (
              <p className="muted-text">No doc warnings.</p>
            ) : (
              <ul className="docs-compact-warnings">
                {data.warnings.slice(0, 8).map((w, idx) => (
                  <li key={idx} className="docs-compact-warning-item">
                    <span className={`docs-warning-badge kind-${w.kind}`}>{w.kind}</span>
                    <span className="docs-warning-msg">{w.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        </div>
      )}

      {!error && data && view === "graph" && (
        <div className="panel docs-graph-panel">
          <div className="docs-graph-controls">
            <label htmlFor="docs-graph-scope" className="docs-graph-label">
              Scope
            </label>
            <select
              id="docs-graph-scope"
              className="docs-graph-select"
              value={selectedTaskCode}
              onChange={(e) => handleSelectTaskScope(e.target.value)}
            >
              <option value="">Whole project ({data.nodes.length} nodes)</option>
              {data.tasks.map((t) => (
                <option key={t.code} value={t.code}>
                  {t.code} — {t.title}
                </option>
              ))}
            </select>
            <span className="muted-text">
              {graphData.nodes.length} nodes · {graphData.edges.length} edges
            </span>
          </div>

          {graphData.nodes.length === 0 ? (
            <p className="muted-text">No nodes to display for this selection.</p>
          ) : (
            <div className="docs-graph-scroll">
              <svg
                className="docs-graph-svg"
                viewBox={`0 0 ${graphLayout.svgWidth} ${graphLayout.svgHeight}`}
                width={graphLayout.svgWidth}
                height={graphLayout.svgHeight}
                role="img"
                aria-label="Project docs and tasks graph"
              >
                <g className="docs-graph-edges">
                  {graphData.edges.map((edge, idx) => {
                    const fromPos = graphLayout.positions.get(edge.from);
                    const toPos = graphLayout.positions.get(edge.to);
                    if (!fromPos || !toPos) return null;
                    const x1 = fromPos.x + graphLayout.nodeW;
                    const y1 = fromPos.y + graphLayout.nodeH / 2;
                    const x2 = toPos.x;
                    const y2 = toPos.y + graphLayout.nodeH / 2;
                    return (
                      <line
                        key={`${edge.from}-${edge.to}-${idx}`}
                        x1={x1}
                        y1={y1}
                        x2={x2}
                        y2={y2}
                        className={`docs-graph-edge edge-${edge.kind}`}
                      />
                    );
                  })}
                </g>

                <g className="docs-graph-nodes">
                  {Array.from(graphLayout.positions.values()).map(({ x, y, node }) => {
                    const label =
                      node.kind === "doc"
                        ? node.name
                        : node.kind === "heading"
                          ? `# ${node.text}`
                          : `${node.code}: ${node.title}`;
                    const truncated = label.length > 26 ? `${label.slice(0, 25)}…` : label;

                    const handleNodeClick = () => {
                      if (node.kind === "doc") {
                        openDoc(node.path, null);
                      } else if (node.kind === "heading") {
                        const parentDoc = data.docs.find((d) => d.id === node.docId);
                        if (parentDoc) openDoc(parentDoc.path, node.text);
                      } else if (node.kind === "task") {
                        handleSelectTaskScope(node.code);
                      }
                    };

                    return (
                      <g
                        key={node.id}
                        transform={`translate(${x}, ${y})`}
                        className={`docs-graph-node node-${node.kind}`}
                        onClick={handleNodeClick}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            handleNodeClick();
                          }
                        }}
                      >
                        <rect
                          width={graphLayout.nodeW}
                          height={graphLayout.nodeH}
                          rx={6}
                          ry={6}
                        />
                        <text x={10} y={23} className="docs-graph-node-text">
                          {truncated}
                        </text>
                      </g>
                    );
                  })}
                </g>
              </svg>
            </div>
          )}
        </div>
      )}

      {!error && data && view === "warnings" && (
        <div className="panel">
          <div className="docs-warning-filters" role="group" aria-label="Filter warnings">
            {(
              [
                ["all", "All"],
                ["broken-link", "Broken links"],
                ["section-without-task", "Unlinked spec"],
                ["task-without-spec", "Tasks without spec"],
                ["task-older-than-doc", "Stale tasks"],
              ] as const
            ).map(([filterKey, label]) => (
              <button
                key={filterKey}
                type="button"
                className={`docs-filter-pill ${warningFilter === filterKey ? "active" : ""}`}
                onClick={() => setWarningFilter(filterKey)}
              >
                {label}
              </button>
            ))}
          </div>

          {filteredWarnings.length === 0 ? (
            <p className="muted-text">No warnings match this filter.</p>
          ) : (
            <ul className="docs-warnings-list">
              {filteredWarnings.map((w, idx) => {
                const targetDoc =
                  w.kind === "broken-link" && w.sourceKind === "doc"
                    ? data.docs.find((d) => d.id === w.sourceId)
                    : w.kind === "section-without-task"
                      ? data.docs.find((d) => d.id === w.docId)
                      : w.kind === "task-older-than-doc"
                        ? data.docs.find((d) => d.id === w.docId)
                        : null;
                const targetHeading = w.kind === "section-without-task" ? w.heading : null;

                return (
                  <li key={idx} className="docs-warning-row">
                    <span className={`docs-warning-badge kind-${w.kind}`}>{w.kind}</span>
                    <span className="docs-warning-msg">{w.message}</span>
                    {targetDoc && (
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        onClick={() => openDoc(targetDoc.path, targetHeading)}
                      >
                        Open doc
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

export default function ProjectDocsPage() {
  return (
    <Suspense fallback={null}>
      <ProjectDocsContent />
    </Suspense>
  );
}
