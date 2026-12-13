import { useHotkeys } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api, bindAccount } from "../../api";
import { setScopeMode, useScopeMode } from "./presentation";

function isWorkRoute(path?: string) {
  return path === "/" || path === "/tasks" || path === "/tasks/";
}

export function useShell() {
  const workOnly = useScopeMode() === "work";
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [contextQuery, setContextQuery] = useState<string | null>(null);
  const { id: openTaskId, ctx: routeContext, agenda } = useSearch({ from: "__root__" });
  const path = useRouterState({ select: (s) => s.location.pathname });
  // During a pending navigation the mounted route can still be the previous one.
  // Do not mount an Outlet unless both its actual match and its destination are safe.
  const matched = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const allowed = !workOnly || (isWorkRoute(path) && isWorkRoute(matched));
  const q = useRouterState({ select: (s) => s.location.search.q });
  useEffect(() => {
    // Old links may contain mixed-view search text. Never render it while the
    // replace is pending (Tasks also ignores q in work-only mode).
    if (workOnly && (routeContext || agenda || q)) {
      void navigate({
        to: ".",
        search: (prev) => {
          const { ctx: _ctx, agenda: _agenda, q: _q, ...rest } = prev;
          return rest;
        },
        replace: true,
        resetScroll: false,
      });
    }
  }, [workOnly, routeContext, agenda, q, navigate]);
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  useHotkeys([["mod+K", () => setPaletteOpen((o) => !o)]]);
  if (me.data) bindAccount(me.data.user.email);
  const activeContext = !workOnly && (contextQuery ?? routeContext);

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      notifications.show({ color: "danger", message: "Could not confirm sign-out. Please try again." });
      return;
    }
    qc.clear();
    window.location.href = "/";
  };

  const closeTask = () =>
    navigate({
      to: ".",
      search: ({ id: _id, ...rest }) => rest,
      replace: true,
      resetScroll: false,
    });
  const closeContext = () => {
    setContextQuery(null);
    if (routeContext)
      void navigate({ to: ".", search: ({ ctx: _ctx, ...rest }) => rest, replace: true, resetScroll: false });
  };
  const selectTask = (id: string) => {
    setContextQuery(null);
    void navigate({ to: ".", search: ({ ctx: _ctx, ...rest }) => ({ ...rest, id }), resetScroll: false });
  };
  return {
    me,
    workOnly,
    allowed,
    openTaskId,
    activeContext,
    logout,
    closeTask,
    closeContext,
    selectTask,
    toggleScope: () => setScopeMode(workOnly ? "all" : "work"),
    paletteOpen,
    openSearch: () => setPaletteOpen(true),
    closeSearch: () => setPaletteOpen(false),
    openContext: setContextQuery,
    retry: () => me.refetch(),
  };
}
