import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
} from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconX } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { Brief, NoteType, Tier } from "../../../shared/types";
import { api } from "../api";
import { RunStatus } from "../components/RunStatus";
import { TaskRow } from "../components/TaskRow";
import { day, newOpId, SOURCE_LABEL, SOURCE_STATE, soon } from "../format";

function QuickAdd() {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [planned, setPlanned] = useState<string | null>(null);
  const [opId, setOpId] = useState(newOpId);
  const add = useMutation({
    mutationFn: () => api.addTask({ title: title.trim(), planned_date: planned, op_id: opId }),
    onSuccess: ({ task }) => {
      notifications.show({ message: `Added ${task.id}` });
      setTitle("");
      setPlanned(null);
      setOpId(newOpId());
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) => notifications.show({ color: "red", title: "Not added", message: err.message }),
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) add.mutate();
      }}
    >
      <Group align="flex-end" gap="xs" wrap="wrap">
        <TextInput
          style={{ flex: 1, minWidth: 220 }}
          label="Quick add"
          placeholder="What do you need to do?"
          value={title}
          maxLength={300}
          onChange={(e) => setTitle(e.currentTarget.value)}
        />
        <DatePickerInput
          label="Plan for"
          placeholder="Any day"
          clearable
          value={planned}
          onChange={setPlanned}
          valueFormat="ddd D MMM"
          w={150}
        />
        <Button type="submit" leftSection={<IconPlus size={16} />} loading={add.isPending} disabled={!title.trim()}>
          Add
        </Button>
      </Group>
    </form>
  );
}

const SECTIONS: { tier: Tier; title: string; open: boolean }[] = [
  { tier: "now", title: "Now", open: true },
  { tier: "today", title: "Today", open: true },
  { tier: "week", title: "This week", open: true },
  { tier: "stale", title: "Still relevant?", open: false },
  { tier: "handed_off", title: "Handed off, in QA", open: false },
  { tier: "later", title: "Later", open: false },
];

function SetupHints() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  if (!me.data) return null;
  const hints: { text: string; tab: string }[] = [];
  if (!me.data.settings_saved)
    hints.push({ text: "Review your settings: name, timezone and sources.", tab: "profile" });
  if (me.data.google.status !== "connected")
    hints.push({
      text: "Connect Google so refreshes can read mail, calendar, chat and meeting notes.",
      tab: "connections",
    });
  if (!me.data.runner) hints.push({ text: "Connect your runner repository so Refresh now works.", tab: "connections" });
  if (me.data.keys.db_token_expires && soon(me.data.keys.db_token_expires))
    hints.push({
      text: `Your runner's database token expires ${me.data.keys.db_token_expires}. Create a new one and update TURSO_AUTH_TOKEN.`,
      tab: "connections",
    });
  if (!hints.length) return null;
  return (
    <Alert color="indigo" title="Finish setting up">
      <Stack gap={4}>
        {hints.map((h) => (
          <Text size="sm" key={h.text}>
            {h.text}{" "}
            <Link to="/settings" search={{ tab: h.tab }}>
              Open settings
            </Link>
          </Text>
        ))}
      </Stack>
    </Alert>
  );
}

function SourceProblems() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const run = me.data?.last_run;
  const bad = Object.entries(run?.sources ?? {}).filter(([, s]) => !["ok", "off"].includes(s.state));
  if (!run || !bad.length) return null;
  return (
    <Stack gap={6}>
      {bad.map(([name, s]) => (
        <Group key={name} gap="xs" wrap="nowrap" align="flex-start">
          <Badge color={SOURCE_STATE[s.state]?.color ?? "red"} variant="light" style={{ flexShrink: 0 }}>
            {SOURCE_LABEL[name] ?? name}: {SOURCE_STATE[s.state]?.label ?? s.state}
          </Badge>
          {s.detail && (
            <Text size="xs" c="dimmed" lineClamp={2}>
              {s.detail}
            </Text>
          )}
        </Group>
      ))}
      <Anchor size="xs" renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: run.id }} />}>
        See this refresh's details and log
      </Anchor>
    </Stack>
  );
}

export function TodayPage() {
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief });
  const b = brief.data;
  return (
    <Stack gap="lg" maw={900}>
      <Group justify="space-between" align="flex-start" wrap="wrap">
        <div>
          <Title order={2}>{b ? day(b.today) : "Today"}</Title>
          {b && (
            <Text c="dimmed" size="sm">
              {b.counts.open} open
              {b.counts.overdue ? ` · ${b.counts.overdue} overdue` : ""}
              {b.counts.closed_today ? ` · ${b.counts.closed_today} closed in the last day` : ""}
            </Text>
          )}
        </div>
        <Stack gap={4} align="flex-end">
          <RunStatus />
        </Stack>
      </Group>
      <SetupHints />
      <SourceProblems />
      <QuickAdd />
      {brief.isPending && <Loader />}
      {brief.error && <Alert color="red">{brief.error.message}</Alert>}
      {b && (
        <>
          <Stack gap="xs">
            <Title order={4}>Top three</Title>
            {b.top.length ? (
              b.top.map((t) => <TaskRow key={t.id} task={t} />)
            ) : (
              <Paper withBorder p="md">
                <Text c="dimmed">Nothing urgent. Plan something for today, or enjoy the quiet.</Text>
              </Paper>
            )}
          </Stack>
          <Accordion multiple defaultValue={SECTIONS.filter((s) => s.open).map((s) => s.tier)} variant="separated">
            {SECTIONS.map(({ tier, title }) => {
              const top = new Set(b.top.map((t) => t.id));
              const list = b.tiers[tier].filter((t) => !top.has(t.id));
              if (!list.length) return null;
              return (
                <Accordion.Item key={tier} value={tier}>
                  <Accordion.Control>
                    <Group gap="xs">
                      <Text fw={600}>{title}</Text>
                      <Badge size="sm" variant="light" color="gray">
                        {list.length}
                      </Badge>
                    </Group>
                  </Accordion.Control>
                  <Accordion.Panel>
                    <Stack gap="xs">
                      {list.map((t) => (
                        <TaskRow key={t.id} task={t} />
                      ))}
                    </Stack>
                  </Accordion.Panel>
                </Accordion.Item>
              );
            })}
          </Accordion>
          {b.waiting_on_others.length > 0 && (
            <Stack gap="xs">
              <Title order={4}>Waiting on others</Title>
              {b.waiting_on_others.map((n) => (
                <Paper key={n.id} withBorder p="sm">
                  <Group justify="space-between" wrap="nowrap">
                    <Text size="sm">
                      <b>{n.title}</b>
                      {n.who ? ` · ${n.who}` : ""}
                      {n.due ? ` · promised ${day(n.due)}` : ""}
                    </Text>
                    {n.link && (
                      <Anchor size="sm" href={n.link} target="_blank" rel="noreferrer">
                        source
                      </Anchor>
                    )}
                  </Group>
                </Paper>
              ))}
            </Stack>
          )}
          <Notes notes={b.notes} />
        </>
      )}
    </Stack>
  );
}

const NOTE_SECTIONS: { type: NoteType; title: string; help: string }[] = [
  { type: "info", title: "Info", help: "Worth keeping up with. Not tasks: act on them if you need to, then dismiss." },
  { type: "announcement", title: "Worth knowing", help: "Recent decisions and changes." },
  { type: "learning", title: "Learning", help: "Shared articles, videos and tools." },
];

function Notes({ notes }: { notes: Brief["notes"] }) {
  const qc = useQueryClient();
  const dismiss = useMutation({
    mutationFn: (id: string) => api.dismissNote(id),
    onSettled: () => qc.invalidateQueries({ queryKey: ["brief"] }),
    onError: (err: Error) => notifications.show({ color: "red", title: "Not dismissed", message: err.message }),
  });
  return (
    <>
      {NOTE_SECTIONS.map(({ type, title, help }) =>
        notes[type].length ? (
          <Stack gap="xs" key={type}>
            <div>
              <Group gap="xs">
                <Title order={4}>{title}</Title>
                <Badge size="sm" variant="light" color="gray">
                  {notes[type].length}
                </Badge>
              </Group>
              <Text size="xs" c="dimmed">
                {help}
              </Text>
            </div>
            {notes[type].map((n) => (
              <Paper key={n.id} withBorder p="sm">
                <Group justify="space-between" wrap="nowrap" gap="xs">
                  <Text size="sm" style={{ minWidth: 0 }}>
                    {n.title}
                    <Text span size="xs" c="dimmed">
                      {" "}
                      · {day(n.first_seen)} · {n.id}
                    </Text>
                  </Text>
                  <Group gap={4} wrap="nowrap">
                    {n.link && (
                      <Anchor size="sm" href={n.link} target="_blank" rel="noreferrer">
                        {type === "learning" ? "open" : "source"}
                      </Anchor>
                    )}
                    <Tooltip label="Dismiss">
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        aria-label={`Dismiss ${n.id}`}
                        loading={dismiss.isPending && dismiss.variables === n.id}
                        onClick={() => dismiss.mutate(n.id)}
                      >
                        <IconX size={16} />
                      </ActionIcon>
                    </Tooltip>
                  </Group>
                </Group>
              </Paper>
            ))}
          </Stack>
        ) : null,
      )}
    </>
  );
}
