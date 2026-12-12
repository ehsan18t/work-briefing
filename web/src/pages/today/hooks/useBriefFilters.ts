import { useDisclosure } from "@mantine/hooks";
import { useMemo, useRef, useState } from "react";
import type { TaskView } from "../../../../../shared/types";
import { setScopeMode } from "../../../app/hooks/presentation";
import type { ScopeMode } from "../../../app/types/scope";
import { PRIORITY_META } from "../../../format";
import { groupByProject } from "../utils/tasks";

export function useBriefFilters(tasks: TaskView[], tab: string, scope: ScopeMode) {
  const [project, setProject] = useState<string | null>(null);
  const [priority, setPriority] = useState("ALL");
  const [group, setGroup] = useState("urgency");
  const [expanded, { toggle }] = useDisclosure();
  const trigger = useRef<HTMLButtonElement>(null);
  const canGroup = tab !== "reviews" && tab !== "personal";
  const canFilterScope = scope !== "work" && (tab === "focus" || tab === "later");
  const canFilterProject = !(canFilterScope && scope === "personal") && tab !== "personal";
  const projects = useMemo(
    () =>
      groupByProject(tasks.filter((t) => t.scope !== "personal")).map(([value, list]) => ({
        value,
        label: `${value} (${list.length})`,
      })),
    [tasks],
  );

  const changeScope = (value: string | null) => {
    if (value === "personal") setProject(null);
    setScopeMode(value === "personal" ? "personal" : "all");
  };
  const active = [
    ...(canFilterScope && scope === "personal"
      ? [{ field: "Scope", value: "Personal only", clear: () => changeScope("all") }]
      : []),
    ...(canFilterProject && project !== null
      ? [{ field: "Project", value: project, clear: () => setProject(null) }]
      : []),
    ...(priority !== "ALL"
      ? [
          {
            field: "Priority",
            value: PRIORITY_META[priority]?.label ?? "Auto / unset",
            clear: () => setPriority("ALL"),
          },
        ]
      : []),
    ...(canGroup && group === "project"
      ? [{ field: "Group by", value: "Project", clear: () => setGroup("urgency") }]
      : []),
  ];
  const remove = (clear: () => void) => () => {
    clear();
    trigger.current?.focus({ preventScroll: true });
  };
  return {
    trigger,
    expanded,
    toggle,
    active: active.map((filter) => ({ ...filter, clear: remove(filter.clear) })),
    clearAll: remove(() => {
      for (const filter of active) filter.clear();
    }),
    scope,
    canFilterScope,
    changeScope,
    project,
    projects,
    canFilterProject,
    setProject: (value: string | null) => {
      if (value !== null && scope === "personal") setScopeMode("all");
      setProject(value);
    },
    priority,
    changePriority: (value: string | null) => setPriority(value || "ALL"),
    group,
    canGroup,
    changeGroup: (value: string | null) => setGroup(value === "project" ? "project" : "urgency"),
  };
}
