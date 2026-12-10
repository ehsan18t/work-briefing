import {
  Alert,
  Anchor,
  Badge,
  Button,
  Divider,
  Drawer,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { parseChecklist } from "../../../shared/checklist";
import { api } from "../api";
import { day, meetingTime } from "../format";
import { EmptyState, SectionHeader } from "./ui";

export function ContextDrawer({
  query,
  timezone = "UTC",
  onClose,
  onSelectTask,
}: {
  query: string;
  timezone?: string;
  onClose: () => void;
  onSelectTask?: (id: string) => void;
}) {
  const navigate = useNavigate();
  const ctx = useQuery({
    queryKey: ["context", query],
    queryFn: () => api.context(query),
    enabled: Boolean(query.trim()),
  });
  const d = ctx.data;
  const openTask = (id: string) => {
    if (onSelectTask) {
      onSelectTask(id);
    } else {
      onClose();
      navigate({ to: ".", search: (prev) => ({ ...prev, id }), resetScroll: false });
    }
  };

  return (
    <Drawer
      opened
      onClose={onClose}
      position="right"
      size="lg"
      title={
        <Group gap="xs">
          <Text fw={600}>Context & memory</Text>
          <Badge size="xs" variant="light" color="brand">
            {query}
          </Badge>
        </Group>
      }
    >
      {ctx.isPending && <Loader size="sm" mt="md" />}
      {ctx.error && (
        <Alert color="red" mt="md">
          {ctx.error.message}
        </Alert>
      )}
      {d && (
        <Stack gap="lg" pt="md">
          {d.open_tasks.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Open tasks & commitments" count={d.open_tasks.length} />
              {d.open_tasks.map((t) => (
                <Paper
                  key={t.id}
                  component="button"
                  type="button"
                  p="xs"
                  radius="md"
                  className="wb-row"
                  style={{ cursor: "pointer", width: "100%", textAlign: "left" }}
                  onClick={() => openTask(t.id)}
                >
                  <Stack gap={3}>
                    <Group gap={6} wrap="wrap">
                      <Text size="sm" fw={500}>
                        {t.title}
                      </Text>
                      {t.priority && (
                        <Badge
                          size="xs"
                          variant="light"
                          color={t.priority === "urgent" ? "red" : t.priority === "high" ? "orange" : "brand"}
                        >
                          {t.priority}
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c="dimmed" className="wb-tabular">
                      {[
                        t.id,
                        t.requester ? `for ${t.requester}` : "",
                        t.due_date ? `due ${day(t.due_date, timezone)}` : "",
                        t.reason,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </Stack>
                </Paper>
              ))}
            </Stack>
          )}

          {d.waiting_on_others.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Waiting on others" count={d.waiting_on_others.length} />
              {d.waiting_on_others.map((w) => (
                <Paper key={w.id} p="xs" radius="md" className="wb-surface-subtle">
                  <Text size="sm" fw={500}>
                    {w.title}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {[w.who, w.due ? `promised ${day(w.due, timezone)}` : "", w.id].filter(Boolean).join(" · ")}
                  </Text>
                </Paper>
              ))}
            </Stack>
          )}

          {d.meetings.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Past meetings & decisions" count={d.meetings.length} />
              {d.meetings.map((m) => (
                <Paper key={m.file_id} p="sm" radius="md" className="wb-surface-subtle">
                  <Stack gap={6}>
                    <Group justify="space-between" wrap="nowrap" gap="xs">
                      <Stack gap={1} style={{ minWidth: 0 }}>
                        <Text size="sm" fw={600}>
                          {m.title}
                        </Text>
                        <Text size="xs" c="dimmed" className="wb-mono">
                          {m.date}
                        </Text>
                      </Stack>
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        component="a"
                        href={m.link}
                        target="_blank"
                        rel="noreferrer"
                        rightSection={<IconExternalLink size={12} />}
                      >
                        Doc
                      </Button>
                    </Group>
                    {m.summary && (
                      <Text size="xs" lh={1.5}>
                        {m.summary}
                      </Text>
                    )}
                    {m.decisions.length > 0 && (
                      <Stack gap={2}>
                        <Text size="xs" fw={600} c="dimmed">
                          Decisions
                        </Text>
                        {m.decisions.map((dec) => (
                          <Text key={dec} size="xs" lh={1.45}>
                            · {dec}
                          </Text>
                        ))}
                      </Stack>
                    )}
                    {m.my_action_items.length > 0 && (
                      <Stack gap={2}>
                        <Text size="xs" fw={600} c="dimmed">
                          Your commitments
                        </Text>
                        {m.my_action_items.map((a) => (
                          <Text key={a.task} size="xs" lh={1.45}>
                            · {a.task}
                            {a.requester ? ` (${a.requester})` : ""}
                          </Text>
                        ))}
                      </Stack>
                    )}
                  </Stack>
                </Paper>
              ))}
            </Stack>
          )}

          {d.upcoming_meetings.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Upcoming meetings" count={d.upcoming_meetings.length} />
              {d.upcoming_meetings.map((m) => (
                <Paper key={m.id} p="xs" radius="md" className="wb-surface-subtle">
                  <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Stack gap={1} style={{ minWidth: 0 }}>
                      <Text size="sm" fw={500} truncate>
                        {m.title}
                      </Text>
                      <Text size="xs" c="dimmed" className="wb-mono">
                        {day(m.day)} · {meetingTime(m.start, m.end, timezone, m.all_day)}
                      </Text>
                    </Stack>
                    {(m.meet_link || m.link) && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        component="a"
                        href={m.meet_link || m.link}
                        target="_blank"
                        rel="noreferrer"
                        rightSection={<IconExternalLink size={12} />}
                      >
                        {m.meet_link ? "Meet" : "Open"}
                      </Button>
                    )}
                  </Group>
                </Paper>
              ))}
            </Stack>
          )}

          {d.personal_notes.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Personal lists & notes" count={d.personal_notes.length} />
              {d.personal_notes.map((n) => {
                const items = parseChecklist(n.body);
                return (
                  <Paper key={n.id} p="xs" radius="md" className="wb-surface-subtle">
                    <Stack gap={4}>
                      <Group justify="space-between" wrap="nowrap" gap="xs">
                        <Text size="sm" fw={600}>
                          {n.title}
                        </Text>
                        <Text size="xs" c="dimmed" className="wb-mono">
                          {n.id}
                        </Text>
                      </Group>
                      {items.length > 0 ? (
                        <Stack gap={2}>
                          {items.slice(0, 8).map((it) => (
                            <Text key={`${it.index}-${it.text}`} size="xs" {...(it.checked ? { c: "dimmed" } : {})}>
                              {it.checked ? "☑" : "☐"} {it.text}
                            </Text>
                          ))}
                        </Stack>
                      ) : (
                        n.body && (
                          <Text size="xs" c="dimmed" lh={1.45}>
                            {n.body.slice(0, 240)}
                          </Text>
                        )
                      )}
                    </Stack>
                  </Paper>
                );
              })}
            </Stack>
          )}

          {d.notes.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Related notes" count={d.notes.length} />
              {d.notes.map((n) => (
                <Paper key={n.id} p="xs" radius="md" className="wb-surface-subtle">
                  {n.link ? (
                    <Anchor size="xs" href={n.link} target="_blank" rel="noreferrer">
                      {n.title}
                    </Anchor>
                  ) : (
                    <Text size="xs">{n.title}</Text>
                  )}
                </Paper>
              ))}
            </Stack>
          )}

          {d.recently_closed_tasks.length > 0 && (
            <>
              <Divider color="var(--wb-border)" />
              <Stack gap="xs">
                <SectionHeader title="Recently completed (30d)" count={d.recently_closed_tasks.length} />
                {d.recently_closed_tasks.map((t) => (
                  <UnstyledButton key={t.id} type="button" style={{ textAlign: "left" }} onClick={() => openTask(t.id)}>
                    <Text size="xs" c="dimmed">
                      ✓ {t.title} ({t.id})
                    </Text>
                  </UnstyledButton>
                ))}
              </Stack>
            </>
          )}

          {!d.open_tasks.length &&
            !d.waiting_on_others.length &&
            !d.meetings.length &&
            !d.upcoming_meetings.length &&
            !d.personal_notes.length &&
            !d.notes.length &&
            !d.recently_closed_tasks.length && (
              <EmptyState message={`No stored tasks, meetings, or notes match "${query}".`} />
            )}
        </Stack>
      )}
    </Drawer>
  );
}
