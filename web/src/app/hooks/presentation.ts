// A presentation preference, not a server permission. Read it before the first React
// render, including on direct links. Keep the spelling written by the old Today control.
import { createNotificationsStore, type NotificationData, notifications } from "@mantine/notifications";
import { createContext, useContext, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { TaskView } from "../../../../shared/types";

import type { ScopeMode } from "../types/scope";

const KEY = "wb-scope-mode";
let savedInBrowser = true;
function readScope(): ScopeMode {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === null || saved === '"all"' || saved === "all") return "all";
    if (saved === '"personal"' || saved === "personal") return "personal";
  } catch {
    savedInBrowser = false;
    // An unreadable preference must not reveal the mixed view on reload.
  }
  return "work";
}

let scope = readScope();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function applyScope(next: ScopeMode) {
  if (scope === next) return;
  scope = next;
  for (const listener of listeners) listener();
}
window.addEventListener("storage", (e) => {
  if (e.key === KEY) applyScope(readScope());
});
// A browser-restored document may still contain the previous mixed DOM. Hide it
// before freezing, and commit the current preference before making it visible again.
window.addEventListener("pagehide", (e) => {
  if (e.persisted) document.documentElement.setAttribute("data-wb-restoring", "");
});
window.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  flushSync(() => applyScope(readScope()));
  document.documentElement.removeAttribute("data-wb-restoring");
});
export function scopeWasSaved() {
  return savedInBrowser;
}

export function setScopeMode(next: ScopeMode) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
    savedInBrowser = true;
  } catch {
    savedInBrowser = false;
    // The explicit choice still applies to this page.
  }
  applyScope(next);
}
export function useScopePreference() {
  return useSyncExternalStore(subscribe, () => scope);
}
export const ScopeContext = createContext<ScopeMode>("work");
export function useScopeMode() {
  return useContext(ScopeContext);
}
export function isWorkTask(task: TaskView) {
  return task.scope === "work";
}

// Normal-view operations may finish after their components unmount. Never show that
// notification store in a presentation; work actions report fixed, task-safe messages.
export const workNotices = createNotificationsStore();
export function useTaskNotice() {
  const workOnly = useScopeMode() === "work";
  return (normal: NotificationData, workMessage: string) => {
    if (workOnly)
      notifications.show({ ...(normal.color ? { color: normal.color } : {}), message: workMessage }, workNotices);
    else notifications.show(normal);
  };
}
