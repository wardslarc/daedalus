"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { InboxItem } from "@daedalus/projects";
import { postJson } from "../csrf-fetch";
import {
  parseStoredIdList,
  resolveNotificationToggle,
  selectItemsToNotify,
  serializeStoredIdList,
  type NotificationPermissionState,
} from "./inbox-notifications-state";

const ENABLED_STORAGE_KEY = "dae_notifications_enabled";
const NOTIFIED_IDS_STORAGE_KEY = "dae_notified_inbox_ids";

function readBrowserPermission(): NotificationPermissionState {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  const perm = window.Notification.permission;
  if (perm === "granted" || perm === "denied" || perm === "default") {
    return perm;
  }
  return "default";
}

function readStoredEnabled(): boolean {
  try {
    return window.localStorage.getItem(ENABLED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(ENABLED_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage failures
  }
}

function readStoredNotifiedIds(): Set<number> {
  try {
    return parseStoredIdList(window.localStorage.getItem(NOTIFIED_IDS_STORAGE_KEY));
  } catch {
    return new Set();
  }
}

function writeStoredNotifiedIds(ids: ReadonlySet<number>): void {
  try {
    window.localStorage.setItem(NOTIFIED_IDS_STORAGE_KEY, serializeStoredIdList(ids));
  } catch {
    // ignore storage failures
  }
}

export type InboxContextValue = {
  items: InboxItem[];
  unreadCount: number;
  notificationsEnabled: boolean;
  notificationsBlocked: boolean;
  toggleNotifications: () => Promise<void>;
  markItemRead: (id: number) => Promise<void>;
  markAllRead: () => Promise<void>;
  refreshInbox: () => Promise<void>;
};

const InboxContext = createContext<InboxContextValue | null>(null);

export function useInbox(): InboxContextValue {
  const ctx = useContext(InboxContext);
  if (!ctx) {
    throw new Error("useInbox must be used inside <InboxProvider>");
  }
  return ctx;
}

export function InboxProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [notificationsBlocked, setNotificationsBlocked] = useState(false);

  const seenIdsRef = useRef<Set<number> | null>(null);
  const notifiedIdsRef = useRef<Set<number> | null>(null);

  const syncPermissionAndPreference = useCallback(() => {
    if (typeof window === "undefined") {
      return { enabled: false, blocked: false, permission: "unsupported" as const };
    }
    const permission = readBrowserPermission();
    const resolved = resolveNotificationToggle(readStoredEnabled(), permission);
    if (resolved.blocked) {
      writeStoredEnabled(false);
    }
    setNotificationsEnabled(resolved.enabled);
    setNotificationsBlocked(resolved.blocked);
    return { ...resolved, permission };
  }, []);

  const refreshInbox = useCallback(async () => {
    try {
      const res = await fetch("/api/inbox", { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) return;
      const json = (await res.json()) as { items?: InboxItem[]; unreadCount?: number };
      const nextItems = Array.isArray(json.items) ? json.items : [];
      const count = typeof json.unreadCount === "number" ? json.unreadCount : nextItems.length;
      setItems(nextItems);
      setUnreadCount(count);

      if (notifiedIdsRef.current === null) {
        notifiedIdsRef.current = readStoredNotifiedIds();
      }
      const permission = readBrowserPermission();
      const resolved = resolveNotificationToggle(readStoredEnabled(), permission);
      if (resolved.blocked) {
        writeStoredEnabled(false);
        setNotificationsEnabled(false);
        setNotificationsBlocked(true);
      }

      const prevNotifiedIds = notifiedIdsRef.current;
      const { toNotify, nextSeenIds, nextNotifiedIds } = selectItemsToNotify({
        items: nextItems,
        prevSeenIds: seenIdsRef.current,
        alreadyNotifiedIds: prevNotifiedIds,
        enabled: resolved.enabled,
        permission,
      });

      seenIdsRef.current = nextSeenIds;
      const notifiedChanged =
        nextNotifiedIds.size !== prevNotifiedIds.size ||
        [...nextNotifiedIds].some((id) => !prevNotifiedIds.has(id));
      if (notifiedChanged) {
        notifiedIdsRef.current = nextNotifiedIds;
        writeStoredNotifiedIds(nextNotifiedIds);
      }
      if (toNotify.length > 0) {
        for (const item of toNotify) {
          new window.Notification(item.title, {
            body: item.projectName,
            tag: `daedalus-inbox-${item.id}`,
          });
        }
      }
    } catch {
      // ignore transient polling errors
    }
  }, []);

  useEffect(() => {
    notifiedIdsRef.current = readStoredNotifiedIds();
    syncPermissionAndPreference();
    void refreshInbox();

    const timer = setInterval(() => {
      void refreshInbox();
    }, 15_000);

    const handleVisibilityOrFocus = () => {
      syncPermissionAndPreference();
    };
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [refreshInbox, syncPermissionAndPreference]);

  const toggleNotifications = useCallback(async () => {
    if (typeof window === "undefined") return;
    let permission = readBrowserPermission();

    if (permission === "denied") {
      writeStoredEnabled(false);
      setNotificationsEnabled(false);
      setNotificationsBlocked(true);
      return;
    }

    if (notificationsEnabled) {
      writeStoredEnabled(false);
      setNotificationsEnabled(false);
      setNotificationsBlocked(false);
      return;
    }

    if (permission === "default" && "Notification" in window) {
      try {
        const result = await window.Notification.requestPermission();
        if (result === "granted" || result === "denied" || result === "default") {
          permission = result;
        } else {
          permission = readBrowserPermission();
        }
      } catch {
        permission = readBrowserPermission();
      }
    }

    if (permission === "denied") {
      writeStoredEnabled(false);
      setNotificationsEnabled(false);
      setNotificationsBlocked(true);
      return;
    }

    writeStoredEnabled(true);
    setNotificationsEnabled(true);
    setNotificationsBlocked(false);
  }, [notificationsEnabled]);

  const markItemRead = useCallback(async (id: number) => {
    try {
      const res = await postJson(`/api/inbox/${id}/read`, {});
      if (res.ok) {
        setItems((prev) => prev.filter((x) => x.id !== id));
        setUnreadCount((prev) => Math.max(0, prev - 1));
      }
    } catch {
      // ignore
    }
  }, []);

  const markAllRead = useCallback(async () => {
    try {
      const res = await postJson("/api/inbox/read-all", {});
      if (res.ok) {
        setItems([]);
        setUnreadCount(0);
      }
    } catch {
      // ignore
    }
  }, []);

  return (
    <InboxContext.Provider
      value={{
        items,
        unreadCount,
        notificationsEnabled,
        notificationsBlocked,
        toggleNotifications,
        markItemRead,
        markAllRead,
        refreshInbox,
      }}
    >
      {children}
    </InboxContext.Provider>
  );
}
