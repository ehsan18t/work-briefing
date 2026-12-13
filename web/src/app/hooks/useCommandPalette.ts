import { useCombobox } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { type TaskScope, TIER_NAMES } from "../../../../shared/types";
import { api } from "../../api";
import { newOpId } from "../../format";
import type { PaletteProps } from "../types/palette";
import { isWorkTask, useScopeMode, useTaskNotice } from "./presentation";

export function useCommandPalette({ opened, onClose, onOpenContext }: PaletteProps) {
  const workOnly = useScopeMode() === "work";
  const notify = useTaskNotice();
  const [q, setQ] = useState("");
  const taskDraft = useRef<{ title: string; scope: TaskScope; op_id: string } | null>(null);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief, enabled: opened });

  useEffect(() => {
    if (!opened) {
      taskDraft.current = null;
      setQ("");
    }
  }, [opened]);

  const addTask = useMutation({
    mutationFn: api.addTask,
    onSuccess: ({ task }, submitted) => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["context"] });
      notify({ message: `Added ${task.scope} task ${task.id}` }, "Work task added.");
      if (taskDraft.current === submitted) {
        taskDraft.current = null;
        onClose();
      }
    },
    onError: (err: Error) =>
      notify({ color: "danger", title: "Not added", message: err.message }, "Task could not be added."),
  });

  const addNote = useMutation({
    mutationFn: (title: string) => api.addPersonalNote({ title, pinned: true }),
    onSuccess: ({ note }) => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["personal-notes"] });
      qc.invalidateQueries({ queryKey: ["context"] });
      notify({ message: `Created list ${note.id}` }, "List created.");
      onClose();
    },
    onError: (err: Error) =>
      notify({ color: "danger", title: "Not created", message: err.message }, "List could not be created."),
  });

  const query = q.trim();
  const needle = query.toLowerCase();
  const matches = useMemo(() => {
    const b = brief.data;
    if (!b) return { tasks: [], notes: [] };
    const allTasks = TIER_NAMES.flatMap((tier) => b.tiers[tier]).filter((t) => !workOnly || isWorkTask(t));
    const tasks = needle
      ? allTasks.filter((t) =>
          `${t.id} ${t.title} ${t.project} ${t.notes} ${t.requester}`.toLowerCase().includes(needle),
        )
      : allTasks.slice(0, 8);
    const notes = workOnly
      ? []
      : needle
        ? b.personal_notes.filter((n) => `${n.id} ${n.title} ${n.body}`.toLowerCase().includes(needle))
        : b.personal_notes.slice(0, 5);
    return { tasks: tasks.slice(0, 10), notes: notes.slice(0, 6) };
  }, [brief.data, needle, workOnly]);

  const store = useCombobox({ opened, onDropdownClose: onClose });
  function choose(value: string) {
    if (value === "personal" || value === "work") {
      if (taskDraft.current?.title !== query || taskDraft.current.scope !== value) {
        taskDraft.current = { title: query, scope: value, op_id: newOpId() };
      }
      addTask.mutate(taskDraft.current);
      return;
    }
    if (value === "list") {
      addNote.mutate(query);
      return;
    }
    onClose();
    if (value === "context") onOpenContext(query);
    else if (value.startsWith("note-")) void navigate({ to: "/", search: { tab: "personal" } });
    else void navigate({ to: ".", search: (prev) => ({ ...prev, id: value }), resetScroll: false });
  }
  return {
    workOnly,
    q,
    query,
    matches,
    store,
    choose,
    loading: brief.isPending,
    error: brief.isError,
    update: (value: string) => {
      store.resetSelectedOption();
      if (taskDraft.current && taskDraft.current.title !== value.trim()) taskDraft.current = null;
      setQ(value);
    },
    pending: addTask.isPending || addNote.isPending,
  };
}
