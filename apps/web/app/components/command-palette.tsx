"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import type { QuickSwitchIndex } from "../../src/services";
import { postJson } from "../csrf-fetch";
import {
  filterPaletteItems,
  isTypingInTerminal,
  matchShortcut,
  type PaletteMode,
} from "./palette-shortcuts";

type SwitcherItem = {
  id: string;
  kind: "project" | "task" | "doc";
  title: string;
  subtitle: string;
  href: string;
  searchText: string;
};

type PaletteAction = {
  id: string;
  label: string;
  hint: string;
  searchText: string;
  run: () => void | Promise<void>;
};

export function CommandPalette() {
  const router = useRouter();
  const pathname = usePathname() ?? "";

  const [mode, setMode] = useState<PaletteMode | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const [indexData, setIndexData] = useState<QuickSwitchIndex | null>(null);
  const [loadingIndex, setLoadingIndex] = useState(false);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeProjectId = useMemo(() => {
    const match = /^\/projects\/([1-9]\d*)(?:\/|$)/.exec(pathname);
    return match ? Number(match[1]) : undefined;
  }, [pathname]);

  const closePalette = useCallback(() => {
    setMode(null);
    setQuery("");
    setActiveIndex(0);
    setActionError(null);
  }, []);

  const loadSearchIndex = useCallback(async (projectId?: number) => {
    setLoadingIndex(true);
    setIndexError(null);
    try {
      const qs = projectId !== undefined ? `?projectId=${projectId}` : "";
      const res = await fetch(`/api/search${qs}`, { cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `Search failed (${res.status})`);
      }
      const json = (await res.json()) as QuickSwitchIndex;
      setIndexData(json);
    } catch (err) {
      setIndexError(err instanceof Error ? err.message : "Failed to load search index");
    } finally {
      setLoadingIndex(false);
    }
  }, []);

  // Global Ctrl+K / Ctrl+P listener (suppressed when typing inside a terminal)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const matched = matchShortcut(e);
      if (!matched) return;
      if (isTypingInTerminal(e.target, document.activeElement)) {
        return;
      }
      e.preventDefault();
      setMode(matched);
      setQuery("");
      setActiveIndex(0);
      setActionError(null);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Fetch workspace index when Quick Switcher opens, and focus input on open
  useEffect(() => {
    if (!mode) return;
    if (mode === "switcher") {
      loadSearchIndex(activeProjectId);
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [mode, activeProjectId, loadSearchIndex]);

  const switcherItems = useMemo<SwitcherItem[]>(() => {
    if (!indexData) return [];
    const items: SwitcherItem[] = [];

    for (const p of indexData.projects) {
      items.push({
        id: `project:${p.id}`,
        kind: "project",
        title: p.name,
        subtitle: `Project · ${p.profile}`,
        href: p.href,
        searchText: `${p.name} ${p.profile} project`,
      });
    }

    for (const t of indexData.tasks) {
      items.push({
        id: `task:${t.projectId}:${t.code}`,
        kind: "task",
        title: `${t.code} — ${t.title}`,
        subtitle: `${t.projectName} · ${t.status}`,
        href: t.href,
        searchText: `${t.code} ${t.title} ${t.projectName} ${t.status} task`,
      });
    }

    for (const d of indexData.docs) {
      items.push({
        id: `doc:${d.projectId}:${d.path}`,
        kind: "doc",
        title: d.name,
        subtitle: `${d.projectName} · ${d.path}`,
        href: d.href,
        searchText: `${d.name} ${d.path} ${d.projectName} doc`,
      });
    }

    return filterPaletteItems(items, query, (item) => item.searchText).slice(0, 40);
  }, [indexData, query]);

  const commandActions = useMemo<PaletteAction[]>(() => {
    const actions: PaletteAction[] = [];

    if (activeProjectId !== undefined) {
      const pid = activeProjectId;
      actions.push(
        {
          id: "proj-chat",
          label: "Open Project Chat",
          hint: "Project",
          searchText: "open project chat intake spec mock plan",
          run: () => router.push(`/projects/${pid}/chat`),
        },
        {
          id: "proj-pipeline",
          label: "Open Pipeline",
          hint: "Project",
          searchText: "open pipeline tasks board",
          run: () => router.push(`/projects/${pid}/pipeline`),
        },
        {
          id: "proj-review",
          label: "Open Review Center",
          hint: "Project",
          searchText: "open review center diff gates",
          run: () => router.push(`/projects/${pid}/review`),
        },
        {
          id: "proj-release",
          label: "Open Release Gate",
          hint: "Project",
          searchText: "open release gate verify ship uat",
          run: () => router.push(`/projects/${pid}/release`),
        },
        {
          id: "proj-changes",
          label: "Open Change Requests",
          hint: "Project",
          searchText: "open change requests cr",
          run: () => router.push(`/projects/${pid}/changes`),
        },
        {
          id: "proj-docs",
          label: "Open Docs",
          hint: "Project",
          searchText: "open docs documentation markdown backlinks",
          run: () => router.push(`/projects/${pid}/docs`),
        },
        {
          id: "proj-docs-graph",
          label: "Open Docs Graph",
          hint: "Project",
          searchText: "open docs graph",
          run: () => router.push(`/projects/${pid}/docs?view=graph`),
        },
        {
          id: "proj-docs-warnings",
          label: "Open Docs Warnings",
          hint: "Project",
          searchText: "open docs warnings broken links",
          run: () => router.push(`/projects/${pid}/docs?view=warnings`),
        },
        {
          id: "proj-sync-plan",
          label: "Sync tasks from PLAN.md",
          hint: "Action",
          searchText: "sync tasks from plan.md pipeline refresh",
          run: async () => {
            const res = await postJson(`/api/projects/${pid}/pipeline`, {});
            if (!res.ok) {
              const body = (await res.json().catch(() => null)) as { error?: string } | null;
              throw new Error(body?.error || `Failed to sync PLAN.md (${res.status})`);
            }
            window.dispatchEvent(new Event("daedalus:pipeline-synced"));
          },
        },
      );
    }

    actions.push(
      {
        id: "nav-projects",
        label: "Go to Projects",
        hint: "Navigation",
        searchText: "go to projects hub",
        run: () => router.push("/projects"),
      },
      {
        id: "nav-workshop",
        label: "Go to Workshop",
        hint: "Navigation",
        searchText: "go to workshop terminal agent",
        run: () => router.push("/workshop"),
      },
      {
        id: "nav-providers",
        label: "Go to Providers & usage",
        hint: "Navigation",
        searchText: "go to providers usage quota",
        run: () => router.push("/providers"),
      },
      {
        id: "open-switcher",
        label: "Open Quick Switcher",
        hint: "Ctrl+K",
        searchText: "open quick switcher jump project task doc",
        run: () => {
          setMode("switcher");
          setQuery("");
          setActiveIndex(0);
        },
      },
      {
        id: "refresh-page",
        label: "Refresh page",
        hint: "Action",
        searchText: "refresh reload page",
        run: () => window.location.reload(),
      },
    );

    return filterPaletteItems(actions, query, (a) => a.searchText);
  }, [activeProjectId, query, router]);

  const listLength = mode === "switcher" ? switcherItems.length : commandActions.length;

  useEffect(() => {
    setActiveIndex((prev) => {
      if (listLength === 0) return 0;
      return Math.min(prev, listLength - 1);
    });
  }, [listLength]);

  const executeActive = useCallback(async () => {
    if (mode === "switcher") {
      const item = switcherItems[activeIndex];
      if (!item) return;
      closePalette();
      router.push(item.href);
      return;
    }
    if (mode === "commands") {
      const action = commandActions[activeIndex];
      if (!action) return;
      if (action.id === "open-switcher") {
        await action.run();
        return;
      }
      try {
        await action.run();
        closePalette();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Action failed");
      }
    }
  }, [activeIndex, closePalette, commandActions, mode, router, switcherItems]);

  if (!mode) return null;

  const isSwitcher = mode === "switcher";
  const dialogLabel = isSwitcher ? "Quick switcher" : "Command palette";
  const inputLabel = isSwitcher ? "Quick switcher search" : "Command palette search";
  const placeholder = isSwitcher
    ? "Jump to project, task, or doc..."
    : "Run a page action...";

  return (
    <div
      className="palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closePalette();
      }}
    >
      <div
        className="palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={dialogLabel}
      >
        <div className="palette-header">
          <span className="palette-mode-badge">{isSwitcher ? "Quick Switcher" : "Command Palette"}</span>
          <span className="palette-shortcut-hint">{isSwitcher ? "Ctrl+K" : "Ctrl+P"}</span>
        </div>

        <input
          ref={inputRef}
          type="text"
          className="palette-input"
          aria-label={inputLabel}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              closePalette();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              if (listLength > 0) {
                setActiveIndex((prev) => (prev + 1) % listLength);
              }
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (listLength > 0) {
                setActiveIndex((prev) => (prev - 1 + listLength) % listLength);
              }
            } else if (e.key === "Enter") {
              e.preventDefault();
              void executeActive();
            }
          }}
        />

        {indexError && isSwitcher && (
          <p className="palette-status palette-status-error">{indexError}</p>
        )}
        {actionError && !isSwitcher && (
          <p className="palette-status palette-status-error">{actionError}</p>
        )}
        {loadingIndex && isSwitcher && !indexData && (
          <p className="palette-status">Loading workspace index...</p>
        )}

        <ul className="palette-list" role="listbox" aria-label={dialogLabel}>
          {isSwitcher ? (
            switcherItems.length === 0 ? (
              <li className="palette-empty">
                {loadingIndex ? "Searching..." : "No matching projects, tasks, or docs."}
              </li>
            ) : (
              switcherItems.map((item, idx) => (
                <li key={item.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`palette-item ${idx === activeIndex ? "active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      closePalette();
                      router.push(item.href);
                    }}
                  >
                    <span className={`palette-kind kind-${item.kind}`}>{item.kind}</span>
                    <span className="palette-item-main">
                      <span className="palette-item-title">{item.title}</span>
                      <span className="palette-item-sub">{item.subtitle}</span>
                    </span>
                  </button>
                </li>
              ))
            )
          ) : commandActions.length === 0 ? (
            <li className="palette-empty">No matching commands.</li>
          ) : (
            commandActions.map((action, idx) => (
              <li key={action.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  className={`palette-item ${idx === activeIndex ? "active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    setActiveIndex(idx);
                    void (async () => {
                      if (action.id === "open-switcher") {
                        await action.run();
                        return;
                      }
                      try {
                        await action.run();
                        closePalette();
                      } catch (err) {
                        setActionError(err instanceof Error ? err.message : "Action failed");
                      }
                    })();
                  }}
                >
                  <span className="palette-item-main">
                    <span className="palette-item-title">{action.label}</span>
                  </span>
                  <span className="palette-action-hint">{action.hint}</span>
                </button>
              </li>
            ))
          )}
        </ul>

        <div className="palette-footer">
          <span>Up/Down to move</span>
          <span>Enter to select</span>
          <span>Esc to close</span>
        </div>
      </div>
    </div>
  );
}
