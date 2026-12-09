import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Checkbox,
  Chip,
  Group,
  Loader,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import {
  IconCalendarEvent,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconGitPullRequest,
  IconPlus,
  IconVideo,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useMemo, useState } from "react";
import {
  type Brief,
  type ClosedNoteView,
  type NoteType,
  PRIORITY_LEVELS,
  type Priority,
  type TaskView,
  TIER_NAMES,
  type Tier,
  type UpcomingMeeting,
} from "../../../shared/types";
import { api } from "../api";
import { RunStatus } from "../components/RunStatus";
import { TaskRow } from "../components/TaskRow";
import { day, meetingTime, newOpId, PRIORITY_META, SOURCE_LABEL, SOURCE_STATE, soon } from "../format";

const TIER_LABEL: Record<Tier, string> = {
  now: "Now",
  today: "Today",
  week: "This week",
  stale: "Still relevant?",
  handed_off: "Handed off, in QA",
  later: "Later",
};

function QuickAdd() {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const [planned, setPlanned] = useState<string | null>(null);
  const [priority, setPriority] = useState<Priority>("");
  const [opId, setOpId] = useState(newOpId);
  const add = useMutation({
    mutationFn: () =>
      api.addTask({
        title: title.trim(),
        planned_date: planned,
        ...(priority ? { priority } : {}),
        op_id: opId,
      }),
    onSuccess: ({ task }) => {
      notifications.show({ message: `Added ${task.id}` });
      setTitle("");
      setPlanned(null);
      setPriority("");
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
        <Select
          label="Priority"
          placeholder="Auto"
          clearable
          w={120}
          value={priority || null}
          onChange={(v) => setPriority((v as Priority) ?? "")}
          data={PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p }))}
        />
        <DatePickerInput
          label="Plan for"
          placeholder="Any day"
          clearable
          value={planned}
          onChange={setPlanned}
          valueFormat="ddd D MMM"
          w={140}
        />
        <Button type="submit" leftSection={<IconPlus size={16} />} loading={add.isPending} disabled={!title.trim()}>
          Add
        </Button>
      </Group>
    </form>
  );
}

function dayHeading(d: string, today: string): string {
  if (d === today) return `Today · ${day(d)}`;
  if (d === dayjs(today).add(1, "day").format("YYYY-MM-DD")) return `Tomorrow · ${day(d)}`;
  return day(d);
}

function UpcomingMeetingsCard({
  meetings,
  today,
  timezone,
}: {
  meetings: UpcomingMeeting[];
  today: string;
  timezone: string;
}) {
  const [open, setOpen] = useState(true);
  const byDay = useMemo(() => {
    const map = new Map<string, UpcomingMeeting[]>();
    for (const m of meetings) {
      const list = map.get(m.day) ?? [];
      list.push(m);
      map.set(m.day, list);
    }
    return [...map.entries()];
  }, [meetings]);

  if (!meetings.length) return null;

  return (
    <Paper withBorder p="sm" radius="md">
      <Group justify="space-between" wrap="nowrap">
        <Group gap="xs" style={{ cursor: "pointer" }} onClick={() => setOpen((o) => !o)}>
          {open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
          <IconCalendarEvent size={17} />
          <Text fw={600} size="sm">
            Upcoming meetings (next 4 days)
          </Text>
          <Badge size="sm" variant="light" color="indigo">
            {meetings.length}
          </Badge>
        </Group>
        <Text size="xs" c="dimmed">
          {timezone}
        </Text>
      </Group>
      {open && (
        <Stack gap="xs" mt="sm">
          {byDay.map(([d, list]) => (
            <Stack key={d} gap={4}>
              <Text size="xs" fw={700} tt="uppercase" c={d === today ? "indigo" : "dimmed"}>
                {dayHeading(d, today)}
              </Text>
              {list.map((m) => (
                <Group key={m.id} justify="space-between" wrap="nowrap" gap="xs" pl="xs">
                  <Group gap="xs" wrap="wrap" style={{ minWidth: 0, flex: 1 }}>
                    <Text size="xs" fw={600} c="dimmed" style={{ minWidth: 120, flexShrink: 0 }}>
                      {meetingTime(m.start, m.end, timezone, m.all_day)}
                    </Text>
                    <Text size="sm" fw={500} style={{ minWidth: 0 }}>
                      {m.title}
                    </Text>
                    {m.rsvp === "needsAction" && (
                      <Badge size="xs" color="yellow" variant="light">
                        Needs RSVP
                      </Badge>
                    )}
                    {m.rsvp === "tentative" && (
                      <Badge size="xs" color="gray" variant="light">
                        Tentative
                      </Badge>
                    )}
                  </Group>
                  <Group gap={4} wrap="nowrap">
                    {m.meet_link && (
                      <Button
                        size="compact-xs"
                        variant="light"
                        color="teal"
                        component="a"
                        href={m.meet_link}
                        target="_blank"
                        rel="noreferrer"
                        leftSection={<IconVideo size={13} />}
                      >
                        Join
                      </Button>
                    )}
                    {m.link && (
                      <Tooltip label="Open in Google Calendar">
                        <ActionIcon
                          size="sm"
                          variant="subtle"
                          component="a"
                          href={m.link}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open in Google Calendar"
                        >
                          <IconExternalLink size={15} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Group>
              ))}
            </Stack>
          ))}
        </Stack>
      )}
    </Paper>
  );
}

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

function groupByProject(tasks: TaskView[]): [string, TaskView[]][] {
  const map = new Map<string, TaskView[]>();
  for (const t of tasks) {
    const key = t.project || "General";
    const list = map.get(key) ?? [];
    list.push(t);
    map.set(key, list);
  }
  return [...map.entries()].sort((a, b) => {
    if (a[0] === "General") return 1;
    if (b[0] === "General") return -1;
    return b[1].length - a[1].length || a[0].localeCompare(b[0]);
  });
}

function TaskSection({
  title,
  badgeColor = "gray",
  tasks,
  subtitle,
  showProject = true,
}: {
  title: string;
  badgeColor?: string;
  tasks: TaskView[];
  subtitle?: string;
  showProject?: boolean;
}) {
  if (!tasks.length) return null;
  return (
    <Stack gap="xs">
      <Group gap="xs" align="center">
        <Title order={5}>{title}</Title>
        <Badge size="sm" variant="light" color={badgeColor}>
          {tasks.length}
        </Badge>
        {subtitle && (
          <Text size="xs" c="dimmed">
            {subtitle}
          </Text>
        )}
      </Group>
      {tasks.map((t) => (
        <TaskRow key={t.id} task={t} showProject={showProject} />
      ))}
    </Stack>
  );
}

function ProjectAccordions({ tasks, defaultOpenCount = 3 }: { tasks: TaskView[]; defaultOpenCount?: number }) {
  const groups = groupByProject(tasks);
  if (!groups.length) return null;
  const defaults = groups.slice(0, defaultOpenCount).map(([p]) => p);
  return (
    <Accordion multiple defaultValue={defaults} variant="separated">
      {groups.map(([project, list]) => (
        <Accordion.Item key={project} value={project}>
          <Accordion.Control>
            <Group gap="xs">
              <Text fw={600}>{project}</Text>
              <Badge size="sm" variant="light" color="gray">
                {list.length}
              </Badge>
            </Group>
          </Accordion.Control>
          <Accordion.Panel>
            <Stack gap="xs">
              {list.map((t) => (
                <TaskRow key={t.id} task={t} showProject={false} />
              ))}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion>
  );
}

function EmptyBox({ message }: { message: string }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Text c="dimmed" size="sm">
        {message}
      </Text>
    </Paper>
  );
}

export function TodayPage() {
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief });
  const b = brief.data;
  const [tab, setTab] = useState<string>("focus");
  const [projectFilter, setProjectFilter] = useState<string>("ALL");
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
  const [groupMode, setGroupMode] = useState<"urgency" | "project">("urgency");

  const allTasks = useMemo(() => {
    if (!b) return [] as TaskView[];
    return TIER_NAMES.flatMap((tier) => b.tiers[tier]);
  }, [b]);

  const projectCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of allTasks) {
      const p = t.project || "General";
      map.set(p, (map.get(p) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => {
      if (a[0] === "General") return 1;
      if (b[0] === "General") return -1;
      return b[1] - a[1] || a[0].localeCompare(b[0]);
    });
  }, [allTasks]);

  const matches = useMemo(
    () => (t: TaskView) => {
      if (projectFilter !== "ALL" && (t.project || "General") !== projectFilter) return false;
      if (priorityFilter !== "ALL" && (t.priority || "auto") !== priorityFilter) return false;
      return true;
    },
    [projectFilter, priorityFilter],
  );

  const filtered = useMemo(() => allTasks.filter(matches), [allTasks, matches]);

  const buckets = useMemo(() => {
    const byTier = (tier: Tier) => filtered.filter((t) => t.tier === tier);
    const prReviews = filtered.filter((t) => t.kind === "review");
    const followUpReviews = prReviews.filter((t) => t.re_review && t.tier !== "later" && t.tier !== "stale");
    const freshReviewsToday = prReviews.filter((t) => !t.re_review && (t.tier === "today" || t.tier === "now"));

    const nowItems = byTier("now");
    const nowIds = new Set(nowItems.map((t) => t.id));
    const focusNow = [...nowItems, ...followUpReviews.filter((t) => !nowIds.has(t.id))];
    const focusNowIds = new Set(focusNow.map((t) => t.id));

    const todayAll = byTier("today").filter((t) => !focusNowIds.has(t.id));
    const directToday = todayAll.filter((t) => !t.source_id);
    const trackedToday = todayAll.filter((t) => Boolean(t.source_id) && !(t.kind === "review" && !t.re_review));
    const weekItems = byTier("week");

    const focusAll = [...focusNow, ...directToday, ...trackedToday, ...weekItems];
    const directAsks = filtered.filter((t) => !t.source_id);
    const trackedWork = filtered.filter((t) => Boolean(t.source_id) && t.kind !== "review");
    const laterAndStale = [...byTier("stale"), ...byTier("later")];

    return {
      focusNow,
      directToday,
      trackedToday,
      weekItems,
      focusAll,
      freshReviewsToday,
      directAsks,
      prReviews,
      followUpReviews: prReviews.filter((t) => t.re_review),
      firstTimeReviews: prReviews.filter((t) => !t.re_review),
      trackedWork,
      laterAndStale,
      staleItems: byTier("stale"),
      laterItems: byTier("later"),
    };
  }, [filtered]);

  const waitingAndFyiCount = b
    ? b.waiting_on_others.length + b.notes.info.length + b.notes.announcement.length + b.notes.learning.length
    : 0;

  return (
    <Stack gap="md" maw={980}>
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

      {b && <UpcomingMeetingsCard meetings={b.upcoming_meetings ?? []} today={b.today} timezone={b.timezone} />}

      <QuickAdd />

      {brief.isPending && <Loader />}
      {brief.error && <Alert color="red">{brief.error.message}</Alert>}

      {b && (
        <>
          <Group justify="space-between" align="center" gap="xs" wrap="wrap">
            <Chip.Group multiple={false} value={projectFilter} onChange={(v) => setProjectFilter(v || "ALL")}>
              <Group gap={6} wrap="wrap">
                <Chip value="ALL" size="xs" variant="light">
                  All ({allTasks.length})
                </Chip>
                {projectCounts.map(([p, count]) => (
                  <Chip key={p} value={p} size="xs" variant="light">
                    {p} ({count})
                  </Chip>
                ))}
              </Group>
            </Chip.Group>
            <Group gap="xs" wrap="wrap">
              <Select
                size="xs"
                w={135}
                value={priorityFilter}
                onChange={(v) => setPriorityFilter(v || "ALL")}
                data={[
                  { value: "ALL", label: "All priorities" },
                  ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
                  { value: "auto", label: "Auto / unset" },
                ]}
              />
              <SegmentedControl
                size="xs"
                value={groupMode}
                onChange={(v) => setGroupMode(v as "urgency" | "project")}
                data={[
                  { value: "urgency", label: "By urgency" },
                  { value: "project", label: "By project" },
                ]}
              />
            </Group>
          </Group>

          <Tabs value={tab} onChange={(v) => setTab(v || "focus")} variant="outline" radius="md">
            <Tabs.List mb="md">
              <Tabs.Tab
                value="focus"
                rightSection={
                  <Badge size="xs" variant="light" color="indigo">
                    {buckets.focusNow.length + buckets.directToday.length + buckets.trackedToday.length}
                  </Badge>
                }
              >
                Focus
              </Tabs.Tab>
              <Tabs.Tab
                value="direct"
                rightSection={
                  <Badge size="xs" variant="light" color="violet">
                    {buckets.directAsks.length}
                  </Badge>
                }
              >
                Direct asks
              </Tabs.Tab>
              <Tabs.Tab
                value="reviews"
                rightSection={
                  <Badge
                    size="xs"
                    variant={buckets.followUpReviews.length ? "filled" : "light"}
                    color={buckets.followUpReviews.length ? "teal" : "gray"}
                  >
                    {buckets.prReviews.length}
                  </Badge>
                }
              >
                PR Reviews
              </Tabs.Tab>
              <Tabs.Tab
                value="tracked"
                rightSection={
                  <Badge size="xs" variant="light" color="blue">
                    {buckets.trackedWork.length}
                  </Badge>
                }
              >
                Jira & My PRs
              </Tabs.Tab>
              <Tabs.Tab
                value="later"
                rightSection={
                  <Badge size="xs" variant="light" color="gray">
                    {buckets.laterAndStale.length}
                  </Badge>
                }
              >
                Later & Stale
              </Tabs.Tab>
              <Tabs.Tab
                value="fyi"
                rightSection={
                  <Badge size="xs" variant="light" color="gray">
                    {waitingAndFyiCount}
                  </Badge>
                }
              >
                Waiting & FYI
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="focus">
              <Stack gap="md">
                {buckets.freshReviewsToday.length > 0 && (
                  <Paper withBorder p="xs" radius="md" bg="var(--mantine-color-default-hover)">
                    <Group justify="space-between" wrap="wrap" gap="xs">
                      <Group gap="xs">
                        <IconGitPullRequest size={16} />
                        <Text size="sm">
                          <b>{buckets.freshReviewsToday.length}</b> first-time PR review
                          {buckets.freshReviewsToday.length === 1 ? "" : "s"} waiting (
                          {groupByProject(buckets.freshReviewsToday)
                            .map(([p, l]) => `${p}: ${l.length}`)
                            .join(", ")}
                          )
                        </Text>
                      </Group>
                      <Button size="compact-xs" variant="light" onClick={() => setTab("reviews")}>
                        Open PR Reviews
                      </Button>
                    </Group>
                  </Paper>
                )}

                {groupMode === "project" ? (
                  buckets.focusAll.length ? (
                    <ProjectAccordions tasks={buckets.focusAll} defaultOpenCount={5} />
                  ) : (
                    <EmptyBox message="Nothing urgent or scheduled for Focus right now." />
                  )
                ) : (
                  <>
                    <TaskSection
                      title="Now & follow-ups"
                      badgeColor="red"
                      tasks={buckets.focusNow}
                      subtitle="Overdue, urgent, due soon, or follow-up PR reviews"
                    />
                    <TaskSection
                      title="Direct asks (untracked)"
                      badgeColor="indigo"
                      tasks={buckets.directToday}
                      subtitle="From Chat, Email or Meetings — not linked to Jira or GitHub"
                    />
                    <TaskSection title="Today — tracked" badgeColor="blue" tasks={buckets.trackedToday} />
                    {buckets.weekItems.length > 0 && (
                      <Accordion
                        variant="separated"
                        defaultValue={buckets.focusNow.length + buckets.directToday.length < 4 ? "week" : null}
                      >
                        <Accordion.Item value="week">
                          <Accordion.Control>
                            <Group gap="xs">
                              <Text fw={600}>This week</Text>
                              <Badge size="sm" variant="light" color="gray">
                                {buckets.weekItems.length}
                              </Badge>
                            </Group>
                          </Accordion.Control>
                          <Accordion.Panel>
                            <Stack gap="xs">
                              {buckets.weekItems.map((t) => (
                                <TaskRow key={t.id} task={t} />
                              ))}
                            </Stack>
                          </Accordion.Panel>
                        </Accordion.Item>
                      </Accordion>
                    )}
                    {!buckets.focusAll.length && (
                      <EmptyBox message="Nothing urgent in Focus. Check PR Reviews, Jira & My PRs, or enjoy the quiet." />
                    )}
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="direct">
              <Stack gap="md">
                {!buckets.directAsks.length ? (
                  <EmptyBox message="No unlinked Chat, Email or Meeting asks matching the current filter." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.directAsks} defaultOpenCount={5} />
                ) : (
                  TIER_NAMES.map((tier) => {
                    const list = buckets.directAsks.filter((t) => t.tier === tier);
                    return (
                      <TaskSection
                        key={tier}
                        title={TIER_LABEL[tier]}
                        badgeColor={tier === "now" ? "red" : tier === "today" ? "indigo" : "gray"}
                        tasks={list}
                      />
                    );
                  })
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="reviews">
              <Stack gap="md">
                {!buckets.prReviews.length ? (
                  <EmptyBox message="No open PR reviews matching the current filter." />
                ) : (
                  <>
                    <TaskSection
                      title="Follow-up reviews (highest priority)"
                      badgeColor="teal"
                      tasks={buckets.followUpReviews}
                      subtitle="PRs you already reviewed once — quick wins to unblock merge"
                    />
                    {buckets.firstTimeReviews.length > 0 && (
                      <Stack gap="xs">
                        <Group gap="xs">
                          <Title order={5}>First-time reviews</Title>
                          <Badge size="sm" variant="light" color="gray">
                            {buckets.firstTimeReviews.length}
                          </Badge>
                        </Group>
                        <ProjectAccordions tasks={buckets.firstTimeReviews} defaultOpenCount={2} />
                      </Stack>
                    )}
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="tracked">
              <Stack gap="md">
                {!buckets.trackedWork.length ? (
                  <EmptyBox message="No Jira tickets or own PRs matching the current filter." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.trackedWork} defaultOpenCount={5} />
                ) : (
                  <>
                    {(["now", "today", "week"] as Tier[]).map((tier) => (
                      <TaskSection
                        key={tier}
                        title={TIER_LABEL[tier]}
                        badgeColor={tier === "now" ? "red" : tier === "today" ? "blue" : "gray"}
                        tasks={buckets.trackedWork.filter((t) => t.tier === tier)}
                      />
                    ))}
                    <Accordion variant="separated" multiple defaultValue={[]}>
                      {(["handed_off", "later", "stale"] as Tier[]).map((tier) => {
                        const list = buckets.trackedWork.filter((t) => t.tier === tier);
                        if (!list.length) return null;
                        return (
                          <Accordion.Item key={tier} value={tier}>
                            <Accordion.Control>
                              <Group gap="xs">
                                <Text fw={600}>{TIER_LABEL[tier]}</Text>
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
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="later">
              <Stack gap="md">
                {!buckets.laterAndStale.length ? (
                  <EmptyBox message="Nothing deferred, low-priority or stale right now." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.laterAndStale} defaultOpenCount={4} />
                ) : (
                  <>
                    <TaskSection
                      title="Still relevant?"
                      badgeColor="yellow"
                      tasks={buckets.staleItems}
                      subtitle="Quiet or possibly finished — confirm, complete or drop"
                    />
                    <TaskSection
                      title="Later & deferred"
                      badgeColor="gray"
                      tasks={buckets.laterItems}
                      subtitle="Low priority, future-planned, or undated backlog"
                    />
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="fyi">
              <Stack gap="md">
                <WaitingOnOthers items={b.waiting_on_others} />
                <Notes notes={b.notes} />
                {waitingAndFyiCount === 0 && <EmptyBox message="No open waiting items or FYI notes right now." />}
                <ClosedNotes items={b.closed_notes ?? []} />
              </Stack>
            </Tabs.Panel>
          </Tabs>
        </>
      )}
    </Stack>
  );
}

function WaitingOnOthers({ items }: { items: Brief["waiting_on_others"] }) {
  const qc = useQueryClient();
  const complete = useMutation({
    mutationFn: (id: string) => api.dismissNote(id),
    onSuccess: (_d, id) => notifications.show({ message: `${id} marked completed` }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["brief"] }),
    onError: (err: Error) => notifications.show({ color: "red", title: "Not saved", message: err.message }),
  });
  if (!items.length) return null;
  return (
    <Stack gap="xs">
      <Group gap="xs">
        <Title order={5}>Waiting on others</Title>
        <Badge size="sm" variant="light" color="gray">
          {items.length}
        </Badge>
      </Group>
      {items.map((n) => (
        <Paper key={n.id} withBorder p="sm" radius="md">
          <Group justify="space-between" wrap="nowrap" gap="sm" align="flex-start">
            <Group wrap="nowrap" gap="sm" align="flex-start" style={{ flex: 1, minWidth: 0 }}>
              <Checkbox
                mt={2}
                aria-label={`Mark ${n.id} completed`}
                checked={false}
                disabled={complete.isPending}
                onChange={() => complete.mutate(n.id)}
              />
              <Text size="sm">
                <b>{n.title}</b>
                {n.who ? ` · ${n.who}` : ""}
                {n.due ? ` · promised ${day(n.due)}` : ""}
              </Text>
            </Group>
            {n.link && (
              <Anchor size="sm" href={n.link} target="_blank" rel="noreferrer" style={{ flexShrink: 0 }}>
                source
              </Anchor>
            )}
          </Group>
        </Paper>
      ))}
    </Stack>
  );
}

const NOTE_SECTIONS: { type: NoteType; title: string; help: string }[] = [
  {
    type: "info",
    title: "Info",
    help: "Worth keeping up with. Check off once handled — stays in Completed for 30 days.",
  },
  { type: "announcement", title: "Worth knowing", help: "Recent decisions and changes." },
  { type: "learning", title: "Learning", help: "Shared articles, videos and tools." },
];

const CLOSED_NOTE_TYPE_LABEL: Record<ClosedNoteView["type"], string> = {
  waiting: "Waiting",
  info: "Info",
  announcement: "Worth knowing",
  learning: "Learning",
};

function Notes({ notes }: { notes: Brief["notes"] }) {
  const qc = useQueryClient();
  const complete = useMutation({
    mutationFn: (id: string) => api.dismissNote(id),
    onSuccess: (_d, id) => notifications.show({ message: `${id} marked completed` }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["brief"] }),
    onError: (err: Error) => notifications.show({ color: "red", title: "Not saved", message: err.message }),
  });
  const present = NOTE_SECTIONS.filter((s) => notes[s.type]?.length);
  if (!present.length) return null;
  return (
    <Stack gap="md">
      {present.map(({ type, title, help }) => (
        <Stack key={type} gap="xs">
          <Group gap="xs" align="baseline">
            <Title order={5}>{title}</Title>
            <Badge size="sm" variant="light" color="gray">
              {notes[type].length}
            </Badge>
            <Text size="xs" c="dimmed">
              {help}
            </Text>
          </Group>
          {notes[type].map((n) => (
            <Paper key={n.id} withBorder p="sm" radius="md">
              <Group wrap="nowrap" gap="sm" align="flex-start">
                <Checkbox
                  mt={2}
                  aria-label={`Mark ${n.id} completed`}
                  checked={false}
                  disabled={complete.isPending}
                  onChange={() => complete.mutate(n.id)}
                />
                <Text size="sm" style={{ flex: 1 }}>
                  {n.link ? (
                    <Anchor href={n.link} target="_blank" rel="noreferrer">
                      {n.title}
                    </Anchor>
                  ) : (
                    n.title
                  )}
                </Text>
              </Group>
            </Paper>
          ))}
        </Stack>
      ))}
    </Stack>
  );
}

function ClosedNotes({ items }: { items: ClosedNoteView[] }) {
  const qc = useQueryClient();
  const reopen = useMutation({
    mutationFn: (id: string) => api.reopenNote(id),
    onSuccess: (_d, id) => notifications.show({ message: `${id} reopened` }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["brief"] }),
    onError: (err: Error) => notifications.show({ color: "red", title: "Not reopened", message: err.message }),
  });
  if (!items.length) return null;
  return (
    <Accordion variant="separated" defaultValue={null}>
      <Accordion.Item value="closed">
        <Accordion.Control>
          <Group gap="xs">
            <Text fw={600}>Completed (last 30 days)</Text>
            <Badge size="sm" variant="light" color="gray">
              {items.length}
            </Badge>
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Stack gap="xs">
            {items.map((n) => (
              <Paper key={n.id} withBorder p="sm" radius="md">
                <Group justify="space-between" wrap="nowrap" gap="sm" align="flex-start">
                  <Group wrap="nowrap" gap="sm" align="flex-start" style={{ flex: 1, minWidth: 0 }}>
                    <Checkbox
                      mt={2}
                      aria-label={`Reopen ${n.id}`}
                      checked
                      disabled={reopen.isPending}
                      onChange={() => reopen.mutate(n.id)}
                    />
                    <Stack gap={2} style={{ minWidth: 0 }}>
                      <Group gap={6} wrap="wrap">
                        <Text size="sm" td="line-through" c="dimmed">
                          {n.title}
                        </Text>
                        <Badge size="xs" variant="light" color="gray">
                          {CLOSED_NOTE_TYPE_LABEL[n.type]}
                        </Badge>
                      </Group>
                      <Text size="xs" c="dimmed">
                        {[n.who, `completed ${day(n.closed_at)}`, n.id].filter(Boolean).join(" · ")}
                      </Text>
                    </Stack>
                  </Group>
                  {n.link && (
                    <Anchor size="sm" href={n.link} target="_blank" rel="noreferrer" style={{ flexShrink: 0 }}>
                      source
                    </Anchor>
                  )}
                </Group>
              </Paper>
            ))}
          </Stack>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
