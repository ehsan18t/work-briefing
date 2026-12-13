import { createRootRoute, createRoute, createRouter, lazyRouteComponent } from "@tanstack/react-router";
import { Shell } from "./app/Shell";

const rootRoute = createRootRoute({
  validateSearch: (s: Record<string, unknown>): { id?: string; ctx?: string; agenda?: string } => ({
    ...(typeof s.id === "string" && /^[TFLW]-\d+$/.test(s.id) ? { id: s.id } : {}),
    ...(typeof s.agenda === "string" && s.agenda.trim() ? { agenda: s.agenda.trim() } : {}),
    ...(typeof s.ctx === "string" && s.ctx.trim() ? { ctx: s.ctx.trim() } : {}),
  }),
  component: Shell,
});

const todayTabs = new Set(["focus", "personal", "direct", "reviews", "tracked", "later", "fyi"]);

const todayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (s: Record<string, unknown>): { tab?: string } =>
    typeof s.tab === "string" && todayTabs.has(s.tab) ? { tab: s.tab } : {},
  component: lazyRouteComponent(() => import("./pages/Today"), "Today"),
});

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: "active" | "closed" | "all" } => ({
    ...(typeof s.q === "string" && s.q ? { q: s.q } : {}),
    ...(s.status === "closed" || s.status === "all" || s.status === "active" ? { status: s.status } : {}),
  }),
  component: lazyRouteComponent(() => import("./pages/Tasks"), "Tasks"),
});

const MONEY_TABS = new Set(["overview", "transactions", "bills", "people", "accounts"]);

const moneyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/money",
  validateSearch: (s: Record<string, unknown>): { tab?: string; month?: string } => ({
    ...(typeof s.tab === "string" && MONEY_TABS.has(s.tab) ? { tab: s.tab } : {}),
    ...(typeof s.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s.month) ? { month: s.month } : {}),
  }),
  component: lazyRouteComponent(() => import("./pages/Money"), "Money"),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (s: Record<string, unknown>): { tab?: string } => (typeof s.tab === "string" ? { tab: s.tab } : {}),
  component: lazyRouteComponent(() => import("./pages/Settings"), "Settings"),
});

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: lazyRouteComponent(() => import("./pages/Run"), "Run"),
});

export const router = createRouter({
  routeTree: rootRoute.addChildren([todayRoute, tasksRoute, moneyRoute, settingsRoute, runRoute]),
  defaultPreload: "intent",
});
