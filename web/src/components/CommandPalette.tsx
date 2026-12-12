import { Badge, Button, Divider, Group, Kbd, Modal, Paper, ScrollArea, Stack, Text, TextInput } from "@mantine/core";
import { IconBrain, IconChecklist, IconNote, IconPlus, IconSearch, IconUser } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { type TaskScope, TIER_NAMES } from "../../../shared/types";
import { api } from "../api";
import { newOpId } from "../format";
import { isWorkTask, useScopeMode, useTaskNotice } from "../presentation";

export function CommandPalette({
  opened,
  onClose,
  onOpenContext,
}: {
  opened: boolean;
  onClose: () => void;
  onOpenContext: (query: string) => void;
}) {
  const workOnly = useScopeMode() === "work";
  const notify = useTaskNotice();
  const [q, setQ] = useState("");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief, enabled: opened });

  useEffect(() => {
    if (!opened) setQ("");
  }, [opened]);

  const addTask = useMutation({
    mutationFn: ({ title, scope }: { title: string; scope: TaskScope }) =>
      api.addTask({ title, scope, op_id: newOpId() }),
    onSuccess: ({ task }) => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["context"] });
      notify({ message: `Added ${task.scope} task ${task.id}` }, "Work task added.");
      onClose();
    },
    onError: (err: Error) =>
      notify({ color: "red", title: "Not added", message: err.message }, "Task could not be added."),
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
      notify({ color: "red", title: "Not created", message: err.message }, "List could not be created."),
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

  return (
    <Modal opened={opened} onClose={onClose} withCloseButton={false} size="lg" padding="sm" radius="lg" yOffset="10vh">
      <Stack gap="sm">
        <TextInput
          autoFocus
          size="md"
          variant="unstyled"
          px="xs"
          leftSection={<IconSearch size={18} stroke={1.8} />}
          rightSection={<Kbd size="xs">Esc</Kbd>}
          placeholder={
            workOnly ? "Search work tasks or type to add..." : "Search tasks, personal lists, or type to add..."
          }
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
        <Divider color="var(--wb-border)" />

        {query && (
          <Group gap="xs" wrap="wrap" px={4}>
            <Button
              size="compact-xs"
              variant="light"
              color="brand"
              leftSection={<IconPlus size={13} />}
              loading={addTask.isPending}
              onClick={() => addTask.mutate({ title: query, scope: "work" })}
            >
              Add work task
            </Button>
            {!workOnly && (
              <>
                <Button
                  size="compact-xs"
                  variant="light"
                  color="teal"
                  leftSection={<IconUser size={13} />}
                  loading={addTask.isPending}
                  onClick={() => addTask.mutate({ title: query, scope: "personal" })}
                >
                  Add personal task
                </Button>
                <Button
                  size="compact-xs"
                  variant="default"
                  leftSection={<IconNote size={13} />}
                  loading={addNote.isPending}
                  onClick={() => addNote.mutate(query)}
                >
                  New personal list
                </Button>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  leftSection={<IconBrain size={13} />}
                  onClick={() => {
                    onClose();
                    onOpenContext(query);
                  }}
                >
                  Search memory & meetings
                </Button>
              </>
            )}
          </Group>
        )}

        <ScrollArea.Autosize mah={380}>
          <Stack gap="xs">
            {matches.notes.length > 0 && (
              <Stack gap={4}>
                <Text size="xs" fw={600} c="dimmed" px={4}>
                  Personal lists & notes
                </Text>
                {matches.notes.map((n) => (
                  <Paper
                    key={n.id}
                    component="button"
                    type="button"
                    px="sm"
                    py={8}
                    radius="md"
                    className="wb-row"
                    style={{ cursor: "pointer", width: "100%", textAlign: "left" }}
                    onClick={() => {
                      onClose();
                      navigate({ to: "/", search: { tab: "personal" } });
                    }}
                  >
                    <Group justify="space-between" wrap="nowrap" gap="xs">
                      <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                        <IconNote
                          size={15}
                          stroke={1.8}
                          style={{ flexShrink: 0, color: "var(--mantine-color-teal-5)" }}
                        />
                        <Text size="sm" fw={500} truncate>
                          {n.title}
                        </Text>
                      </Group>
                      <Group gap={6} wrap="nowrap">
                        {n.checklist.total > 0 && (
                          <Badge size="xs" variant="light" color="teal" className="wb-tabular">
                            {n.checklist.done}/{n.checklist.total}
                          </Badge>
                        )}
                        <Text size="xs" c="dimmed" className="wb-mono">
                          {n.id}
                        </Text>
                      </Group>
                    </Group>
                  </Paper>
                ))}
              </Stack>
            )}

            {matches.tasks.length > 0 && (
              <Stack gap={4}>
                <Text size="xs" fw={600} c="dimmed" px={4}>
                  Open tasks
                </Text>
                {matches.tasks.map((t) => (
                  <Paper
                    key={t.id}
                    component="button"
                    type="button"
                    px="sm"
                    py={8}
                    radius="md"
                    className="wb-row"
                    style={{ cursor: "pointer", width: "100%", textAlign: "left" }}
                    onClick={() => {
                      onClose();
                      navigate({ to: ".", search: (prev) => ({ ...prev, id: t.id }), resetScroll: false });
                    }}
                  >
                    <Group justify="space-between" wrap="nowrap" gap="xs">
                      <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                        <IconChecklist
                          size={15}
                          stroke={1.8}
                          style={{ flexShrink: 0, color: "var(--mantine-color-brand-5)" }}
                        />
                        <Text size="sm" fw={500} truncate>
                          {t.title}
                        </Text>
                      </Group>
                      <Group gap={6} wrap="nowrap">
                        {t.scope === "personal" && (
                          <Badge size="xs" variant="light" color="teal">
                            Personal
                          </Badge>
                        )}
                        {t.checklist.total > 0 && (
                          <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                            {t.checklist.done}/{t.checklist.total}
                          </Badge>
                        )}
                        <Text size="xs" c="dimmed" className="wb-mono">
                          {t.id}
                        </Text>
                      </Group>
                    </Group>
                  </Paper>
                ))}
              </Stack>
            )}

            {!matches.tasks.length && !matches.notes.length && (
              <Text size="sm" c="dimmed" ta="center" py="md">
                {query
                  ? workOnly
                    ? "No matching open work tasks."
                    : "No open matches. Use the quick actions above to create or search memory."
                  : "No open tasks yet."}
              </Text>
            )}
          </Stack>
        </ScrollArea.Autosize>
      </Stack>
    </Modal>
  );
}
