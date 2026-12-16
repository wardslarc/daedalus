import { describe, expect, it } from "vitest";
import type { InboxItem } from "@daedalus/projects";
import {
  parseStoredIdList,
  resolveNotificationToggle,
  selectItemsToNotify,
  serializeStoredIdList,
} from "./inbox-notifications-state.js";

function makeItem(id: number, title = `Item ${id}`): InboxItem {
  return {
    id,
    projectId: 1,
    projectName: "Demo",
    kind: "failed_check",
    title,
    link: `/projects/1/pipeline#T${id}`,
    read: false,
    createdAt: "2026-12-16T00:00:00.000Z",
  };
}

describe("inbox notification state", () => {
  it("seeds initial items without notifying and never notifies the same item twice", () => {
    const item1 = makeItem(1);
    const item2 = makeItem(2);

    // First poll after load: seeds seen IDs, fires 0 notifications
    const first = selectItemsToNotify({
      items: [item1],
      prevSeenIds: null,
      alreadyNotifiedIds: new Set(),
      enabled: true,
      permission: "granted",
    });
    expect(first.toNotify).toEqual([]);
    expect([...first.nextSeenIds]).toEqual([1]);

    // Second poll: item 2 arrives -> notifies only item 2
    const second = selectItemsToNotify({
      items: [item2, item1],
      prevSeenIds: first.nextSeenIds,
      alreadyNotifiedIds: first.nextNotifiedIds,
      enabled: true,
      permission: "granted",
    });
    expect(second.toNotify.map((i) => i.id)).toEqual([2]);

    // Third poll with same items -> notifies nothing
    const third = selectItemsToNotify({
      items: [item2, item1],
      prevSeenIds: second.nextSeenIds,
      alreadyNotifiedIds: second.nextNotifiedIds,
      enabled: true,
      permission: "granted",
    });
    expect(third.toNotify).toEqual([]);

    // Even if prevSeenIds resets (e.g. disappearance + reappearance), alreadyNotifiedIds blocks duplicate
    const persisted = parseStoredIdList(serializeStoredIdList(third.nextNotifiedIds));
    const afterMissing = selectItemsToNotify({
      items: [item2, item1],
      prevSeenIds: new Set(),
      alreadyNotifiedIds: persisted,
      enabled: true,
      permission: "granted",
    });
    expect(afterMissing.toNotify).toEqual([]);
  });

  it("forces notifications off and marks blocked when browser permission is denied", () => {
    expect(resolveNotificationToggle(true, "denied")).toEqual({
      enabled: false,
      blocked: true,
    });
    expect(resolveNotificationToggle(false, "denied")).toEqual({
      enabled: false,
      blocked: true,
    });
    expect(resolveNotificationToggle(true, "granted")).toEqual({
      enabled: true,
      blocked: false,
    });
  });
});
