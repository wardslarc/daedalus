import type { InboxItem } from "@daedalus/projects";

export type NotificationPermissionState = "default" | "granted" | "denied" | "unsupported";

export function parseStoredIdList(raw: string | null): Set<number> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<number>();
    for (const v of parsed) {
      if (typeof v === "number" && Number.isInteger(v) && v > 0) {
        out.add(v);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export function serializeStoredIdList(ids: ReadonlySet<number>, limit = 500): string {
  const arr = [...ids];
  const sliced = arr.length > limit ? arr.slice(arr.length - limit) : arr;
  return JSON.stringify(sliced);
}

/**
 * Computes which newly arrived unread inbox items should trigger a browser notification.
 * Never returns an item that was already seen or already notified.
 */
export function selectItemsToNotify(opts: {
  items: readonly InboxItem[];
  prevSeenIds: ReadonlySet<number> | null;
  alreadyNotifiedIds: ReadonlySet<number>;
  enabled: boolean;
  permission: NotificationPermissionState;
}): {
  toNotify: InboxItem[];
  nextSeenIds: Set<number>;
  nextNotifiedIds: Set<number>;
} {
  const nextSeenIds = new Set(opts.items.map((item) => item.id));
  const nextNotifiedIds = new Set(opts.alreadyNotifiedIds);
  const toNotify: InboxItem[] = [];

  if (opts.prevSeenIds === null) {
    for (const item of opts.items) {
      nextNotifiedIds.add(item.id);
    }
  } else if (opts.enabled && opts.permission === "granted") {
    for (const item of opts.items) {
      if (!opts.prevSeenIds.has(item.id) && !nextNotifiedIds.has(item.id)) {
        toNotify.push(item);
        nextNotifiedIds.add(item.id);
      }
    }
  }

  return { toNotify, nextSeenIds, nextNotifiedIds };
}

/**
 * Resolves effective toggle state and blocked status from saved preference and browser permission.
 */
export function resolveNotificationToggle(
  storedEnabled: boolean,
  permission: NotificationPermissionState,
): { enabled: boolean; blocked: boolean } {
  if (permission === "denied") {
    return { enabled: false, blocked: true };
  }
  return { enabled: storedEnabled, blocked: false };
}
