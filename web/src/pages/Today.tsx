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
  SegmentedControl,
  Select,
  Stack,
  Tabs,
  Text,
  Title,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconArrowRight,
  IconBolt,
  IconCalendarEvent,
  IconChevronDown,
  IconCircleCheck,
  IconClockExclamation,
  IconExternalLink,
  IconFilter,
  IconFolder,
  IconGitPullRequest,
  IconListCheck,
  IconSparkles,
  IconStack2,
  IconVideo,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useMemo, useRef, useState } from "react";
import {
  type Brief,
  type ClosedNoteView,
  type NoteType,
  PRIORITY_LEVELS,
  type TaskView,
  TIER_NAMES,
  type Tier,
  type UpcomingMeeting,
} from "../../../shared/types";
import { api } from "../api";
import { NewTask } from "../components/NewTask";
import { RefreshBriefButton, RunStatus, useLatestRun } from "../components/RunStatus";
import { TaskRow } from "../components/TaskRow";
import { EmptyState, NoteRow, SectionHeader } from "../components/ui";
import { day, meetingTime, PRIORITY_META, SOURCE_LABEL, SOURCE_STATE, soon } from "../format";

const TIER_LABEL: Record<Tier, string> = {
  now: "Now",
  today: "Today",
  week: "This week",
  stale: "Still relevant?",
  handed_off: "Handed off, in QA",
  later: "Later",
};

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
  const [expanded, setExpanded] = useState<boolean>();
  const wide = useMediaQuery("(min-width: 67.5em)", false, { getInitialValueInEffect: false });
  const open = expanded ?? wide;
  const byDay = useMemo(() => {
    const map = new Map<string, UpcomingMeeting[]>();
    for (const m of meetings) {
      const list = map.get(m.day) ?? [];
      list.push(m);
      map.set(m.day, list);
    }
    return [...map.entries()];
  }, [meetings]);

  return (
    <section className="wb-card wb-agenda">
      <Title order={2} className="wb-agenda-title">
        <UnstyledButton
          className="wb-rail-heading wb-agenda-toggle"
          aria-expanded={open}
          aria-controls="upcoming-meetings"
          onClick={() => setExpanded(!open)}
        >
          <span className="wb-section-icon" data-tone="brand">
            <IconCalendarEvent size={19} stroke={1.75} />
          </span>
          <span className="wb-agenda-label">
            <span>Upcoming meetings</span>
            <small>{meetings.length} in the next 4 days</small>
          </span>
          <IconChevronDown className="wb-agenda-chevron" size={17} stroke={1.8} />
        </UnstyledButton>
      </Title>
      <div id="upcoming-meetings" hidden={!open} className="wb-agenda-body">
        {meetings.length ? (
          <>
            {byDay.map(([d, list]) => (
              <div key={d} className="wb-agenda-day">
                <Title order={3}>{dayHeading(d, today)}</Title>
                {list.map((m) => (
                  <div key={m.id} className="wb-meeting-row">
                    <div className="wb-meeting-content">
                      <Text size="xs" fw={600} className="wb-meeting-time wb-tabular">
                        {meetingTime(m.start, m.end, timezone, m.all_day)}
                      </Text>
                      <Text size="sm" fw={600} className="wb-wrap">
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
                    </div>
                    <Group gap={4} wrap="nowrap" className="wb-meeting-actions">
                      {m.meet_link && (
                        <Button
                          size="xs"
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
                            size={36}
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
                  </div>
                ))}
              </div>
            ))}
            <Text className="wb-agenda-zone" size="xs" c="dimmed">
              Times in {timezone}
            </Text>
          </>
        ) : (
          <Text size="sm" c="dimmed">
            No upcoming meetings.
          </Text>
        )}
      </div>
    </section>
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
    <section className="wb-task-section">
      <SectionHeader
        title={title}
        count={tasks.length}
        badgeColor={badgeColor}
        icon={badgeColor === "red" ? <IconBolt size={18} stroke={1.8} /> : <IconListCheck size={18} stroke={1.8} />}
        {...(subtitle ? { subtitle } : {})}
      />
      <div className="wb-row-list">
        {tasks.map((t) => (
          <TaskRow key={t.id} task={t} showProject={showProject} />
        ))}
      </div>
    </section>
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
            <div className="wb-row-list">
              {list.map((t) => (
                <TaskRow key={t.id} task={t} showProject={false} />
              ))}
            </div>
          </Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion>
  );
}

export function TodayPage() {
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief });
  const run = useLatestRun();
  const b = brief.data;
  const [tab, setTab] = useState<string>("focus");
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
  const [groupMode, setGroupMode] = useState<"urgency" | "project">("urgency");
  const [showFilters, setShowFilters] = useState(false);
  const reviewsTab = useRef<HTMLButtonElement>(null);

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
      if (projectFilter !== null && (t.project || "General") !== projectFilter) return false;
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
  const activeFilters =
    Number(projectFilter !== null) + Number(priorityFilter !== "ALL") + Number(groupMode === "project");
  const tabs = [
    {
      id: "focus",
      label: "Focus",
      count: buckets.focusAll.length,
    },
    { id: "direct", label: "Direct asks", count: buckets.directAsks.length },
    { id: "reviews", label: "PR reviews", count: buckets.prReviews.length },
    { id: "tracked", label: "Jira & my PRs", count: buckets.trackedWork.length },
    { id: "later", label: "Later & stale", count: buckets.laterAndStale.length },
    { id: "fyi", label: "Waiting & FYI", count: waitingAndFyiCount },
  ];
  const stats = [
    { label: "Open tasks", value: b?.counts.open, tone: "brand", icon: IconListCheck },
    { label: "Overdue", value: b?.counts.overdue, tone: "red", icon: IconClockExclamation },
    { label: "Done in 24h", value: b?.counts.closed_today, tone: "violet", icon: IconCircleCheck },
  ];

  return (
    <div className="wb-page wb-today">
      <header className="wb-hero">
        <div className="wb-hero-art" aria-hidden="true">
          <span className="wb-hero-orbits" />
          <span className="wb-hero-orb">
            <IconStack2 size={66} stroke={1.05} />
          </span>
          <span className="wb-hero-spark wb-hero-spark-first">
            <IconSparkles size={21} stroke={1.3} />
          </span>
          <span className="wb-hero-spark wb-hero-spark-second">
            <IconSparkles size={13} stroke={1.3} />
          </span>
        </div>
        <div className="wb-hero-copy">
          {b && (
            <time className="wb-hero-date" dateTime={b.today}>
              <IconCalendarEvent size={16} stroke={1.75} />
              {dayjs(b.today).format("dddd, D MMMM YYYY")}
            </time>
          )}
          <Title order={1} className="wb-hero-title">
            Today’s brief
          </Title>
          <Text className="wb-hero-description">Ranked work and upcoming meetings.</Text>
          <div className="wb-hero-actions">
            <NewTask onBrief />
            <RefreshBriefButton latest={run.latest} refresh={run.refresh} />
          </div>
        </div>
      </header>

      {b && (
        <dl className="wb-stats" aria-label="Task summary">
          {stats.map(({ label, value, tone, icon: Icon }) => (
            <div className="wb-card wb-stat" key={label}>
              <span className="wb-section-icon" data-tone={tone} aria-hidden="true">
                <Icon size={22} stroke={1.75} />
              </span>
              <dt>{label}</dt>
              <dd className="wb-tabular">{value?.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      )}

      <SetupHints />
      <SourceProblems />

      <div className="wb-today-grid">
        <section className="wb-queue" aria-labelledby="task-queue-title">
          <div className="wb-queue-heading">
            <Title order={2} id="task-queue-title">
              Task queue
            </Title>
            <Anchor className="wb-inline-link wb-queue-all" renderRoot={(props) => <Link {...props} to="/tasks" />}>
              All tasks <IconArrowRight size={15} stroke={1.8} />
            </Anchor>
            {b && (
              <Button
                className="wb-filter-toggle"
                variant={activeFilters ? "light" : "default"}
                size="xs"
                leftSection={<IconFilter size={16} stroke={1.7} />}
                aria-expanded={showFilters}
                aria-controls="queue-filters"
                onClick={() => setShowFilters(!showFilters)}
              >
                Filters{activeFilters ? ` (${activeFilters})` : ""}
              </Button>
            )}
          </div>
          {brief.isPending && (
            <div className="wb-loading" role="status">
              <Loader size="sm" /> Loading brief…
            </div>
          )}
          {brief.error && (
            <Alert color="red" title="Brief unavailable">
              <Text size="sm">{brief.error.message}</Text>
              <Button variant="light" color="red" size="xs" mt="xs" onClick={() => brief.refetch()}>
                Try again
              </Button>
            </Alert>
          )}
          {b && (
            <Tabs
              value={tab}
              onChange={(v) => setTab(v || "focus")}
              variant="unstyled"
              className="wb-tabs wb-queue-tabs"
            >
              <div className="wb-card wb-queue-controls">
                <Tabs.List aria-label="Task views">
                  {tabs.map(({ id, label, count }) => (
                    <Tabs.Tab
                      key={id}
                      value={id}
                      ref={id === "reviews" ? reviewsTab : undefined}
                      rightSection={<span className="wb-count wb-tabular">{count}</span>}
                    >
                      {label}
                    </Tabs.Tab>
                  ))}
                </Tabs.List>
                <div className="wb-queue-filters" id="queue-filters" data-expanded={showFilters || undefined}>
                  <Select
                    aria-label="Filter by project"
                    placeholder="All projects"
                    leftSection={<IconFolder size={16} stroke={1.7} />}
                    value={projectFilter}
                    onChange={setProjectFilter}
                    data={projectCounts.map(([value, count]) => ({ value, label: `${value} (${count})` }))}
                    searchable
                    clearable
                    nothingFoundMessage="No matching projects"
                  />
                  <Select
                    aria-label="Filter by priority"
                    leftSection={<IconFilter size={16} stroke={1.7} />}
                    value={priorityFilter}
                    onChange={(v) => setPriorityFilter(v || "ALL")}
                    data={[
                      { value: "ALL", label: "All priorities" },
                      ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
                      { value: "auto", label: "Auto / unset" },
                    ]}
                  />
                  <SegmentedControl
                    aria-label="Group tasks"
                    size="sm"
                    value={groupMode}
                    onChange={(v) => setGroupMode(v as "urgency" | "project")}
                    data={[
                      { value: "urgency", label: "By urgency" },
                      { value: "project", label: "By project" },
                    ]}
                  />
                </div>
              </div>

              <Tabs.Panel value="focus">
                <Stack gap="lg">
                  {groupMode === "urgency" && (
                    <TaskSection
                      title="Now & follow-ups"
                      badgeColor="red"
                      tasks={buckets.focusNow}
                      subtitle="Overdue, urgent, due soon, or follow-up reviews"
                    />
                  )}
                  {buckets.freshReviewsToday.length > 0 && (
                    <Paper className="wb-card wb-review-callout">
                      <span className="wb-section-icon" data-tone="brand">
                        <IconGitPullRequest size={20} stroke={1.75} />
                      </span>
                      <div>
                        <Text size="sm">
                          <Text span fw={600} className="wb-tabular">
                            {buckets.freshReviewsToday.length}
                          </Text>{" "}
                          first-time PR review{buckets.freshReviewsToday.length === 1 ? "" : "s"} waiting
                        </Text>
                        <Text size="xs" c="dimmed">
                          {groupByProject(buckets.freshReviewsToday)
                            .map(([p, l]) => `${p} (${l.length})`)
                            .join(" · ")}
                        </Text>
                      </div>
                      <Button
                        className="wb-review-action"
                        size="xs"
                        variant="light"
                        onClick={() => {
                          setTab("reviews");
                          reviewsTab.current?.focus();
                        }}
                      >
                        Open reviews
                      </Button>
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
                        title="Direct asks"
                        badgeColor="brand"
                        tasks={buckets.directToday}
                        subtitle="Requests from chat, email, or meetings"
                      />
                      <TaskSection title="Today (tracked)" badgeColor="brand" tasks={buckets.trackedToday} />
                      {buckets.weekItems.length > 0 && (
                        <Accordion
                          key={JSON.stringify([projectFilter, priorityFilter])}
                          variant="separated"
                          defaultValue={
                            projectFilter ||
                            priorityFilter !== "ALL" ||
                            buckets.focusNow.length + buckets.directToday.length < 4
                              ? "week"
                              : null
                          }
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
                              <div className="wb-row-list">
                                {buckets.weekItems.map((t) => (
                                  <TaskRow key={t.id} task={t} />
                                ))}
                              </div>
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
                    <EmptyState message="No direct requests match the current filters." />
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
                                <div className="wb-row-list">
                                  {list.map((t) => (
                                    <TaskRow key={t.id} task={t} />
                                  ))}
                                </div>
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
          )}
        </section>
        <aside className="wb-today-rail" aria-label="Meetings and refresh status">
          {b && <UpcomingMeetingsCard meetings={b.upcoming_meetings ?? []} today={b.today} timezone={b.timezone} />}
          <RunStatus latest={run.latest} loading={run.loading} error={run.error} />
        </aside>
      </div>
    </div>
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
      <div className="wb-row-list">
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
      </div>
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
          <div className="wb-row-list">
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
          </div>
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
          <div className="wb-row-list">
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
          </div>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
