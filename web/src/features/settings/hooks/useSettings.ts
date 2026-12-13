import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";

const route = getRouteApi("/settings");

export const settingSections = [
  { value: "profile", label: "Profile" },
  { value: "projects", label: "Projects" },
  { value: "sources", label: "Sources" },
  { value: "model", label: "Model" },
  { value: "brief", label: "Brief" },
  { value: "notifications", label: "Notifications" },
  { value: "connections", label: "Connections" },
];

export function useSettings() {
  const { tab, ...search } = route.useSearch();
  const [googleBlocked, setGoogleBlocked] = useState(false);
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const settings = useQuery({
    queryKey: ["settings", me.data?.user.email],
    queryFn: api.settings,
    enabled: Boolean(me.data),
    staleTime: 10_000,
  });

  const selected = settingSections.find((section) => section.value === tab);
  const previous = useRef(selected);
  const back = useRef<HTMLAnchorElement>(null);
  const index = useRef<HTMLElement>(null);
  useEffect(() => {
    const from = previous.current;
    previous.current = selected;
    if (from === selected || !window.matchMedia("(width < 48em)").matches) return;
    if (selected) back.current?.focus({ preventScroll: true });
    else if (from) index.current?.querySelector<HTMLAnchorElement>(`[data-section="${from.value}"]`)?.focus();
  }, [selected]);
  return { selected, search, me, settings, back, index, googleBlocked, setGoogleBlocked };
}
