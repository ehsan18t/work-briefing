import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { useAiOverview } from "../../ai/hooks/useAiPanel";
import { aiSettingsRoute } from "../../ai/settingsRoute";

const route = getRouteApi("/settings");

const settingSections = [
  { value: "profile", label: "Profile" },
  { value: "projects", label: "Projects" },
  { value: "sources", label: "Sources" },
  { value: "model", label: "Model" },
  { value: "brief", label: "Brief" },
  { value: "notifications", label: "Notifications" },
  { value: "connections", label: "Connections" },
];

const aiSection = { value: "ai", label: "AI connections and presets" };
const withAi = [...settingSections, aiSection];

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

  const ai = useAiOverview(me.data?.user.email ?? "");
  const aiRoute = aiSettingsRoute(tab === aiSection.value, ai);
  const sections = aiRoute.showLink ? withAi : settingSections;
  const selected = aiRoute.detail ? aiSection : settingSections.find((section) => section.value === tab);
  const previous = useRef(selected);
  const back = useRef<HTMLAnchorElement>(null);
  const index = useRef<HTMLElement>(null);
  useEffect(() => {
    const from = previous.current;
    previous.current = selected;
    if (from === selected || !window.matchMedia("(width < 48em)").matches) return;
    if (selected) back.current?.focus({ preventScroll: true });
    else if (from) {
      const prior = index.current?.querySelector<HTMLAnchorElement>(`[data-section="${from.value}"]`);
      (prior ?? index.current?.querySelector("a"))?.focus();
    }
  }, [selected]);
  return {
    ai,
    sections,
    selected,
    search,
    me,
    settings,
    back,
    index,
    googleBlocked,
    setGoogleBlocked,
  };
}
