import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Chip,
  Divider,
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
  IconSparkles,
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
import { EmptyState, NoteRow, SectionHeader } from "../components/ui";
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
    <Paper p="xs" radius="md" className="wb-card">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) add.mutate();
        }}
      >
        <Group align="center" gap="xs" wrap="wrap">
          <TextInput
            style={{ flex: 1, minWidth: 220 }}
            size="sm"
            variant="unstyled"
            px="xs"
            leftSection={<IconPlus size={16} stroke={2} style={{ color: "var(--wb-text-subtle)" }} />}
            aria-label="Quick add task"
            placeholder="Add a task..."
            value={title}
            maxLength={300}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
          <Select
            size="xs"
            aria-label="Priority"
            placeholder="Priority"
            clearable
            w={118}
            value={priority || null}
            onChange={(v) => setPriority((v as Priority) ?? "")}
            data={PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p }))}
          />
          <DatePickerInput
            size="xs"
            aria-label="Plan for"
            placeholder="Schedule"
            clearable
            value={planned}
            onChange={setPlanned}
            valueFormat="ddd D MMM"
            w={130}
          />
          <Button
            type="submit"
            size="xs"
            leftSection={<IconPlus size={14} stroke={2.2} />}
            loading={add.isPending}
            disabled={!title.trim()}
          >
            Add
          </Button>
        </Group>
      </form>
    </Paper>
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
    <Paper p="sm" radius="md" className="wb-card">
      <Group justify="space-between" wrap="nowrap" style={{ cursor: "pointer" }} onClick={() => setOpen((o) => !o)}>
        <Group gap="xs" wrap="nowrap">
          {open ? (
            <IconChevronDown size={15} stroke={2} style={{ color: "var(--wb-text-muted)" }} />
          ) : (
            <IconChevronRight size={15} stroke={2} style={{ color: "var(--wb-text-muted)" }} />
          )}
          <IconCalendarEvent size={16} stroke={1.9} style={{ color: "var(--mantine-color-brand-5)" }} />
          <Text fw={600} size="sm">
            Upcoming meetings
          </Text>
          <Badge size="xs" variant="light" color="brand" className="wb-tabular">
            {meetings.length}
          </Badge>
          <Text size="xs" c="dimmed" visibleFrom="xs">
            Next 4 days
          </Text>
        </Group>
        <Text size="xs" c="dimmed" className="wb-mono">
          {timezone}
        </Text>
      </Group>
      {open && (
        <Stack gap="xs" mt="sm">
          <Divider color="var(--wb-border)" />
          {byDay.map(([d, list]) => (
            <Stack key={d} gap={2}>
              <Text
                size="xs"
                fw={600}
                tt="uppercase"
                px={8}
                pt={4}
                c={d === today ? "brand" : "dimmed"}
                style={{ letterSpacing: "0.04em" }}
              >
                {dayHeading(d, today)}
              </Text>
              {list.map((m) => (
                <Group key={m.id} justify="space-between" wrap="nowrap" gap="xs" className="wb-meeting-row">
                  <Group gap="sm" wrap="wrap" style={{ minWidth: 0, flex: 1 }}>
                    <Text size="xs" fw={500} c="dimmed" className="wb-mono" style={{ minWidth: 132, flexShrink: 0 }}>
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
                        leftSection={<IconVideo size={13} stroke={2} />}
                      >
                        Join
                      </Button>
                    )}
                    {m.link && (
                      <Tooltip label="Open in Google Calendar">
                        <ActionIcon
                          size="sm"
                          variant="subtle"
                          color="gray"
                          component="a"
                          href={m.link}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open in Google Calendar"
                        >
                          <IconExternalLink size={15} stroke={1.8} />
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
  if (!me.data.runner) hints.push({ text: "Connect your runner repository so Refresh works.", tab: "connections" });
  if (me.data.keys.db_token_expires && soon(me.data.keys.db_token_expires))
    hints.push({
      text: `Your runner's database token expires ${me.data.keys.db_token_expires}. Create a new one and update TURSO_AUTH_TOKEN.`,
      tab: "connections",
    });
  if (!hints.length) return null;
  return (
    <Alert color="brand" title="Finish setting up">
      <Stack gap={4}>
        {hints.map((h) => (
          <Text size="sm" key={h.text}>
            {h.text}{" "}
            <Anchor
              size="sm"
              fw={500}
              renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: h.tab }} />}
            >
              Open settings
            </Anchor>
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
    <Paper p="sm" radius="md" className="wb-surface-subtle">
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
        <Anchor
          size="xs"
          fw={500}
          renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: run.id }} />}
        >
          See this refresh's details and log
        </Anchor>
      </Stack>
    </Paper>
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
      <SectionHeader title={title} count={tasks.length} badgeColor={badgeColor} {...(subtitle ? { subtitle } : {})} />
      <Stack gap={6}>
        {tasks.map((t) => (
          <TaskRow key={t.id} task={t} showProject={showProject} />
        ))}
      </Stack>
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
              <Text fw={600} size="sm">
                {project}
              </Text>
              <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                {list.length}
              </Badge>
            </Group>
          </Accordion.Control>
          <Accordion.Panel>
            <Stack gap={6}>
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
      <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
        <Stack gap={6}>
          <Title order={2}>{b ? day(b.today) : "Today"}</Title>
          {b && (
            <Group gap={6} wrap="wrap">
              <Badge size="sm" variant="default" className="wb-tabular">
                {b.counts.open} open
              </Badge>
              {b.counts.overdue > 0 && (
                <Badge size="sm" variant="light" color="red" className="wb-tabular">
                  {b.counts.overdue} overdue
                </Badge>
              )}
              {b.counts.closed_today > 0 && (
                <Badge size="sm" variant="light" color="teal" className="wb-tabular">
                  {b.counts.closed_today} done in last 24h
                </Badge>
              )}
            </Group>
          )}
        </Stack>
        <Stack gap={4} align="flex-end">
          <RunStatus />
        </Stack>
      </Group>

      <SetupHints />
      <SourceProblems />

      {b && <UpcomingMeetingsCard meetings={b.upcoming_meetings ?? []} today={b.today} timezone={b.timezone} />}

      <QuickAdd />

      {brief.isPending && <Loader size="sm" />}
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

          <Tabs value={tab} onChange={(v) => setTab(v || "focus")} variant="unstyled" className="wb-tabs">
            <Tabs.List mb="md">
              <Tabs.Tab
                value="focus"
                rightSection={
                  <Badge size="xs" variant="light" color="brand" className="wb-tabular">
                    {buckets.focusNow.length + buckets.directToday.length + buckets.trackedToday.length}
                  </Badge>
                }
              >
                Focus
              </Tabs.Tab>
              <Tabs.Tab
                value="direct"
                rightSection={
                  <Badge size="xs" variant="light" color="gray" className="wb-tabular">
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
                    className="wb-tabular"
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
                  <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                    {buckets.trackedWork.length}
                  </Badge>
                }
              >
                Jira & My PRs
              </Tabs.Tab>
              <Tabs.Tab
                value="later"
                rightSection={
                  <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                    {buckets.laterAndStale.length}
                  </Badge>
                }
              >
                Later & Stale
              </Tabs.Tab>
              <Tabs.Tab
                value="fyi"
                rightSection={
                  <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                    {waitingAndFyiCount}
                  </Badge>
                }
              >
                Waiting & FYI
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="focus">
              <Stack gap="lg">
                {buckets.freshReviewsToday.length > 0 && (
                  <Paper px="sm" py="xs" radius="md" className="wb-surface-subtle">
                    <Group justify="space-between" wrap="wrap" gap="xs">
                      <Group gap="xs">
                        <IconGitPullRequest size={16} stroke={1.9} style={{ color: "var(--mantine-color-brand-5)" }} />
                        <Text size="sm">
                          <Text span fw={600} className="wb-tabular">
                            {buckets.freshReviewsToday.length}
                          </Text>{" "}
                          first-time PR review{buckets.freshReviewsToday.length === 1 ? "" : "s"} waiting (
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
                    <EmptyState
                      message="Nothing urgent or scheduled for Focus right now."
                      icon={<IconSparkles size={18} stroke={1.7} />}
                    />
                  )
                ) : (
                  <>
                    <TaskSection
                      title="Now & follow-ups"
                      badgeColor="red"
                      tasks={buckets.focusNow}
                      subtitle="Overdue, urgent, due soon, or follow-up reviews"
                    />
                    <TaskSection
                      title="Direct asks"
                      badgeColor="brand"
                      tasks={buckets.directToday}
                      subtitle="From Chat, Email, or Meetings (not in Jira or GitHub)"
                    />
                    <TaskSection title="Today (tracked)" badgeColor="brand" tasks={buckets.trackedToday} />
                    {buckets.weekItems.length > 0 && (
                      <Accordion
                        variant="separated"
                        defaultValue={buckets.focusNow.length + buckets.directToday.length < 4 ? "week" : null}
                      >
                        <Accordion.Item value="week">
                          <Accordion.Control>
                            <Group gap="xs">
                              <Text fw={600} size="sm">
                                This week
                              </Text>
                              <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                                {buckets.weekItems.length}
                              </Badge>
                            </Group>
                          </Accordion.Control>
                          <Accordion.Panel>
                            <Stack gap={6}>
                              {buckets.weekItems.map((t) => (
                                <TaskRow key={t.id} task={t} />
                              ))}
                            </Stack>
                          </Accordion.Panel>
                        </Accordion.Item>
                      </Accordion>
                    )}
                    {!buckets.focusAll.length && (
                      <EmptyState
                        message="Nothing urgent in Focus. Check PR Reviews, Jira & My PRs, or enjoy the quiet."
                        icon={<IconSparkles size={18} stroke={1.7} />}
                      />
                    )}
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="direct">
              <Stack gap="lg">
                {!buckets.directAsks.length ? (
                  <EmptyState message="No unlinked Chat, Email or Meeting asks matching the current filter." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.directAsks} defaultOpenCount={5} />
                ) : (
                  TIER_NAMES.map((tier) => {
                    const list = buckets.directAsks.filter((t) => t.tier === tier);
                    return (
                      <TaskSection
                        key={tier}
                        title={TIER_LABEL[tier]}
                        badgeColor={tier === "now" ? "red" : tier === "today" ? "brand" : "gray"}
                        tasks={list}
                      />
                    );
                  })
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="reviews">
              <Stack gap="lg">
                {!buckets.prReviews.length ? (
                  <EmptyState message="No open PR reviews matching the current filter." />
                ) : (
                  <>
                    <TaskSection
                      title="Follow-up reviews"
                      badgeColor="teal"
                      tasks={buckets.followUpReviews}
                      subtitle="PRs you already reviewed once"
                    />
                    {buckets.firstTimeReviews.length > 0 && (
                      <Stack gap="xs">
                        <SectionHeader title="First-time reviews" count={buckets.firstTimeReviews.length} />
                        <ProjectAccordions tasks={buckets.firstTimeReviews} defaultOpenCount={2} />
                      </Stack>
                    )}
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="tracked">
              <Stack gap="lg">
                {!buckets.trackedWork.length ? (
                  <EmptyState message="No Jira tickets or own PRs matching the current filter." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.trackedWork} defaultOpenCount={5} />
                ) : (
                  <>
                    {(["now", "today", "week"] as Tier[]).map((tier) => (
                      <TaskSection
                        key={tier}
                        title={TIER_LABEL[tier]}
                        badgeColor={tier === "now" ? "red" : tier === "today" ? "brand" : "gray"}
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
                                <Text fw={600} size="sm">
                                  {TIER_LABEL[tier]}
                                </Text>
                                <Badge size="xs" variant="light" color="gray" className="wb-tabular">
                                  {list.length}
                                </Badge>
                              </Group>
                            </Accordion.Control>
                            <Accordion.Panel>
                              <Stack gap={6}>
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
              <Stack gap="lg">
                {!buckets.laterAndStale.length ? (
                  <EmptyState message="Nothing deferred, low-priority or stale right now." />
                ) : groupMode === "project" ? (
                  <ProjectAccordions tasks={buckets.laterAndStale} defaultOpenCount={4} />
                ) : (
                  <>
                    <TaskSection
                      title="Still relevant?"
                      badgeColor="yellow"
                      tasks={buckets.staleItems}
                      subtitle="Quiet or possibly finished"
                    />
                    <TaskSection
                      title="Later & deferred"
                      badgeColor="gray"
                      tasks={buckets.laterItems}
                      subtitle="Low priority, scheduled later, or undated"
                    />
                  </>
                )}
              </Stack>
            </Tabs.Panel>

            <Tabs.Panel value="fyi">
              <Stack gap="lg">
                <WaitingOnOthers items={b.waiting_on_others} />
                <Notes notes={b.notes} />
                {waitingAndFyiCount === 0 && <EmptyState message="No open waiting items or FYI notes right now." />}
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
      <SectionHeader title="Waiting on others" count={items.length} />
      <Stack gap={6}>
        {items.map((n) => (
          <NoteRow
            key={n.id}
            id={n.id}
            title={n.title}
            link={n.link}
            disabled={complete.isPending}
            meta={[n.who, n.due ? `Promised ${day(n.due)}` : "", n.id].filter(Boolean).join(" · ")}
            onToggle={() => complete.mutate(n.id)}
          />
        ))}
      </Stack>
    </Stack>
  );
}

const NOTE_SECTIONS: { type: NoteType; title: string; help: string }[] = [
  {
    type: "info",
    title: "Info",
    help: "Check off when handled. Stays in Completed for 30 days.",
  },
  { type: "announcement", title: "Worth knowing", help: "Decisions and team updates." },
  { type: "learning", title: "Learning", help: "Shared links, docs, and tools." },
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
    <Stack gap="lg">
      {present.map(({ type, title, help }) => (
        <Stack key={type} gap="xs">
          <SectionHeader title={title} count={notes[type].length} subtitle={help} />
          <Stack gap={6}>
            {notes[type].map((n) => (
              <NoteRow
                key={n.id}
                id={n.id}
                title={n.title}
                link={n.link}
                disabled={complete.isPending}
                meta={n.id}
                onToggle={() => complete.mutate(n.id)}
              />
            ))}
          </Stack>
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
            <Text fw={600} size="sm">
              Completed (last 30 days)
            </Text>
            <Badge size="xs" variant="light" color="gray" className="wb-tabular">
              {items.length}
            </Badge>
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Stack gap={6}>
            {items.map((n) => (
              <NoteRow
                key={n.id}
                id={n.id}
                title={n.title}
                link={n.link}
                checked
                disabled={reopen.isPending}
                badge={CLOSED_NOTE_TYPE_LABEL[n.type]}
                meta={[n.who, `Completed ${day(n.closed_at)}`, n.id].filter(Boolean).join(" · ")}
                onToggle={() => reopen.mutate(n.id)}
              />
            ))}
          </Stack>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
