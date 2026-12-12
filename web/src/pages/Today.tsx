import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Drawer,
  Group,
  Loader,
  Menu,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Tabs,
  Text,
  Title,
  Tooltip,
  UnstyledButton,
  VisuallyHidden,
} from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconBrain,
  IconCalendarEvent,
  IconChevronDown,
  IconExternalLink,
  IconFilter,
  IconFolder,
  IconGitPullRequest,
  IconVideo,
  IconX,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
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
import { PersonalNotesSection } from "../components/PersonalNotes";
import { RemindersSection } from "../components/RemindersSection";
import { RefreshBriefButton, RunStatus, useLatestRun } from "../components/RunStatus";
import { TaskRow } from "../components/TaskRow";
import { EmptyState, NoteRow, SectionHeader } from "../components/ui";
import { day, localDayKey, meetingTime, PRIORITY_META, SOURCE_LABEL, SOURCE_STATE, soon } from "../format";
import { type ScopeMode, setScopeMode, useScopeMode } from "../presentation";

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

function Agenda({
  meetings,
  today,
  timezone,
  onContext,
  showTitle = true,
}: {
  meetings: UpcomingMeeting[];
  today: string;
  timezone: string;
  onContext: (query: string) => void;
  showTitle?: boolean;
}) {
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
    <section className="wb-agenda">
      {showTitle && <Title order={2}>Agenda</Title>}
      <Text size="xs" c="dimmed" className="wb-agenda-range">
        Next 4 days
      </Text>
      <div className="wb-agenda-body">
        {meetings.length ? (
          <>
            {byDay.map(([d, list]) => (
              <div key={d} className="wb-agenda-day">
                <Title order={3}>{dayHeading(d, today)}</Title>
                {list.map((m) => (
                  <div key={m.id} className="wb-meeting-row">
                    <div className="wb-meeting-content">
                      <Text className="wb-meeting-time wb-tabular" size="xs" c="dimmed">
                        {meetingTime(m.start, m.end, timezone, m.all_day)}
                      </Text>
                      <Text size="sm" fw={500} className="wb-wrap">
                        {m.title}
                      </Text>
                      {m.rsvp === "needsAction" && (
                        <Text size="xs" className="wb-meeting-rsvp">
                          Needs RSVP
                        </Text>
                      )}
                      {m.rsvp === "tentative" && (
                        <Text size="xs" c="dimmed">
                          Tentative
                        </Text>
                      )}
                    </div>
                    <Group gap={4} wrap="nowrap" className="wb-meeting-actions">
                      <Tooltip label="Context & memory">
                        <ActionIcon
                          size={32}
                          variant="subtle"
                          color="gray"
                          aria-label={`Context for ${m.title}`}
                          onClick={() => onContext(m.title)}
                        >
                          <IconBrain size={15} stroke={1.8} />
                        </ActionIcon>
                      </Tooltip>
                      {m.meet_link && (
                        <Button
                          size="xs"
                          variant="light"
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
  tasks,
  subtitle,
  showProject = true,
  showScope = true,
}: {
  title: string;
  tasks: TaskView[];
  subtitle?: string;
  showProject?: boolean;
  showScope?: boolean;
}) {
  if (!tasks.length) return null;
  return (
    <section className="wb-task-section">
      <SectionHeader title={title} count={tasks.length} {...(subtitle ? { subtitle } : {})} />
      <ul className="wb-row-list">
        {tasks.map((t) => (
          <TaskRow key={t.id} task={t} showProject={showProject} showScope={showScope} />
        ))}
      </ul>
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
            <ul className="wb-row-list">
              {list.map((t) => (
                <TaskRow key={t.id} task={t} showProject={false} />
              ))}
            </ul>
          </Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion>
  );
}

export function TodayPage() {
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief });
  const scopeMode = useScopeMode();
  const workOnly = scopeMode === "work";
  const run = useLatestRun(!workOnly);
  const navigate = useNavigate();
  const routeTab = useRouterState({
    select: (s) => (s.location.search as { tab?: string }).tab,
  });
  const b = brief.data;
  const VALID_TABS = new Set(["focus", "personal", "direct", "reviews", "tracked", "later", "fyi"]);
  const tab = routeTab && VALID_TABS.has(routeTab) ? routeTab : "focus";
  const setTab = (next: string) => {
    navigate({
      to: "/",
      search: (prev) => {
        const { tab: _old, ...rest } = prev as Record<string, unknown>;
        return next === "focus" ? rest : { ...rest, tab: next };
      },
      replace: true,
      resetScroll: false,
    });
  };
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
  const [groupMode, setGroupMode] = useState<"urgency" | "project">("urgency");
  const [showFilters, setShowFilters] = useState(false);
  const [agendaOpen, agenda] = useDisclosure(false);
  const wide = useMediaQuery("(min-width: 70em)", false, { getInitialValueInEffect: false });
  const taskOpen = useRouterState({ select: (s) => Boolean(s.location.search.id) });
  const withAgenda = !workOnly && wide && !taskOpen;
  const mobile = useMediaQuery("(max-width: 47.99em)", false, { getInitialValueInEffect: false });
  const viewHeading = useRef<HTMLHeadingElement>(null);
  const viewSelector = useRef<HTMLButtonElement>(null);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const effectiveTab = workOnly && (tab === "personal" || tab === "fyi") ? "focus" : tab;
  const canGroup = effectiveTab !== "reviews" && effectiveTab !== "fyi" && effectiveTab !== "personal";

  const openContext = (query: string) =>
    navigate({ to: ".", search: (prev) => ({ ...prev, ctx: query }), resetScroll: false });

  const allTasks = useMemo(() => {
    if (!b) return [] as TaskView[];
    return TIER_NAMES.flatMap((tier) => b.tiers[tier]).filter((t) =>
      scopeMode === "all" ? true : t.scope === scopeMode,
    );
  }, [b, scopeMode]);

  const projectCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of allTasks) {
      if (t.scope === "personal") continue;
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
      if (projectFilter !== null && t.scope !== "personal" && (t.project || "General") !== projectFilter) return false;
      if (priorityFilter !== "ALL" && (t.priority || "auto") !== priorityFilter) return false;
      return true;
    },
    [projectFilter, priorityFilter],
  );

  const filtered = useMemo(() => allTasks.filter(matches), [allTasks, matches]);
  const todayStr = b?.today ?? dayjs().format("YYYY-MM-DD");
  const tz = b?.timezone;

  const buckets = useMemo(() => {
    const byTier = (tier: Tier) => filtered.filter((t) => t.tier === tier);
    const workOnly = filtered.filter((t) => t.scope !== "personal");
    const personalTasks = filtered.filter((t) => t.scope === "personal");

    const prReviews = workOnly.filter((t) => t.kind === "review");
    const followUpReviews = prReviews.filter((t) => t.re_review && t.tier !== "later" && t.tier !== "stale");
    const freshReviewsToday = prReviews.filter((t) => !t.re_review && (t.tier === "today" || t.tier === "now"));

    const nowItems = byTier("now");
    const nowIds = new Set(nowItems.map((t) => t.id));
    const focusNow = [...nowItems, ...followUpReviews.filter((t) => !nowIds.has(t.id))];
    const focusNowIds = new Set(focusNow.map((t) => t.id));

    const focusPersonalToday = personalTasks.filter(
      (t) =>
        !focusNowIds.has(t.id) &&
        (t.priority === "urgent" ||
          t.priority === "high" ||
          localDayKey(t.due_date, tz) === todayStr ||
          t.planned_date === todayStr),
    );
    const focusPersonalIds = new Set(focusPersonalToday.map((t) => t.id));

    const todayWork = workOnly.filter((t) => t.tier === "today" && !focusNowIds.has(t.id));
    const directToday = todayWork.filter((t) => !t.source_id);
    const trackedToday = todayWork.filter((t) => Boolean(t.source_id) && !(t.kind === "review" && !t.re_review));
    const weekItems = byTier("week").filter((t) => !focusNowIds.has(t.id) && !focusPersonalIds.has(t.id));

    const focusAll = [...focusNow, ...focusPersonalToday, ...directToday, ...trackedToday, ...weekItems];
    const directAsks = workOnly.filter((t) => !t.source_id);
    const trackedWork = workOnly.filter((t) => Boolean(t.source_id) && t.kind !== "review");
    const laterAndStale = [...byTier("stale"), ...byTier("later")];

    return {
      focusNow,
      focusPersonalToday,
      directToday,
      trackedToday,
      weekItems,
      focusAll,
      freshReviewsToday,
      directAsks,
      personalTasks,
      prReviews,
      followUpReviews: prReviews.filter((t) => t.re_review),
      firstTimeReviews: prReviews.filter((t) => !t.re_review),
      trackedWork,
      laterAndStale,
      staleItems: byTier("stale"),
      laterItems: byTier("later"),
    };
  }, [filtered, todayStr, tz]);

  const personalNotes = scopeMode === "work" ? [] : (b?.personal_notes ?? []);
  const waitingAndFyiCount =
    b && !workOnly
      ? b.waiting_on_others.length + b.notes.info.length + b.notes.announcement.length + b.notes.learning.length
      : 0;
  const showProjectFilter = scopeMode !== "personal" && effectiveTab !== "personal";
  const filters = [
    ...(showProjectFilter && projectFilter !== null
      ? [{ field: "Project", value: projectFilter, clear: () => setProjectFilter(null) }]
      : []),
    ...(priorityFilter !== "ALL"
      ? [
          {
            field: "Priority",
            value: PRIORITY_META[priorityFilter]?.label ?? "Auto / unset",
            clear: () => setPriorityFilter("ALL"),
          },
        ]
      : []),
    ...(canGroup && groupMode === "project"
      ? [{ field: "Group by", value: "Project", clear: () => setGroupMode("urgency") }]
      : []),
  ];
  const focusTab = {
    id: "focus",
    label: "Focus",
    count: buckets.focusAll.length,
  };
  const tabs = [
    focusTab,
    ...(scopeMode !== "work"
      ? [
          {
            id: "personal",
            label: "Personal",
            count: buckets.personalTasks.length + personalNotes.length,
          },
        ]
      : []),
    { id: "direct", label: "Direct asks", count: buckets.directAsks.length },
    { id: "reviews", label: "PR reviews", count: buckets.prReviews.length },
    { id: "tracked", label: "Jira & my PRs", count: buckets.trackedWork.length },
    { id: "later", label: "Later & stale", count: buckets.laterAndStale.length },
    ...(!workOnly ? [{ id: "fyi", label: "Waiting & FYI", count: waitingAndFyiCount }] : []),
  ];
  const currentView = tabs.find(({ id }) => id === effectiveTab) ?? focusTab;
  const stats = b
    ? [
        { label: "open", value: scopeMode === "all" ? b.counts.open : allTasks.length },
        {
          label: "overdue",
          value: scopeMode === "all" ? b.counts.overdue : allTasks.filter((t) => (t.overdue ?? 0) > 0).length,
        },
        ...(!workOnly ? [{ label: "done in 24h", value: b.counts.closed_today }] : []),
      ]
    : [];
  const status = <RunStatus latest={run.latest} loading={run.loading} error={run.error} />;
  const firstReviews = buckets.freshReviewsToday.length;
  const emptyFocus =
    projectFilter !== null || priorityFilter !== "ALL"
      ? "No tasks match these filters."
      : "Nothing needs attention today.";
  const openReviews = () => {
    setTab("reviews");
    requestAnimationFrame(() => (mobile ? viewSelector : viewHeading).current?.focus({ preventScroll: true }));
  };

  return (
    <div className="wb-today">
      <header className="wb-day-header">
        <div>
          <Title order={1} className="wb-page-title">
            Today
          </Title>
          {b && (
            <time className="wb-brief-date" dateTime={b.today}>
              {dayjs(b.today).format("dddd, D MMMM")}
            </time>
          )}
        </div>
        <div className="wb-day-actions">
          {!workOnly && (
            <SegmentedControl
              size="xs"
              aria-label="Visibility scope"
              value={scopeMode}
              onChange={(v) => {
                const next = v as ScopeMode;
                setScopeMode(next);
                if (next === "personal") setProjectFilter(null);
                if (next === "work" && tab === "personal") setTab("focus");
              }}
              data={[
                { value: "all", label: "All" },
                { value: "work", label: "Work only" },
                { value: "personal", label: "Personal" },
              ]}
            />
          )}
          {!workOnly && !withAgenda && (
            <Button
              size="sm"
              variant="default"
              onClick={agenda.open}
              leftSection={<IconCalendarEvent size={16} stroke={1.8} />}
            >
              Agenda
            </Button>
          )}
          {!workOnly && <RefreshBriefButton latest={run.latest} refresh={run.refresh} />}
        </div>
        {b && (
          <dl className="wb-task-summary" aria-label="Task summary">
            {stats.map(({ label, value }) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="wb-tabular">{value.toLocaleString()}</dd>
              </div>
            ))}
          </dl>
        )}
      </header>

      {!workOnly && <SetupHints />}
      {!workOnly && <SourceProblems />}

      {brief.isPending && (
        <div className="wb-loading" role="status">
          <Loader size="sm" /> Loading brief…
        </div>
      )}
      {brief.error && (
        <Alert color="red" title="Brief unavailable">
          <Text size="sm">{workOnly ? "Could not load work tasks." : brief.error.message}</Text>
          <Button variant="light" color="red" size="xs" mt="xs" onClick={() => brief.refetch()}>
            Try again
          </Button>
        </Alert>
      )}

      <div className="wb-brief-workspace" data-agenda={withAgenda || undefined}>
        {b && (
          <Tabs
            value={effectiveTab}
            onChange={(v) => setTab(v || "focus")}
            variant="unstyled"
            orientation="vertical"
            className="wb-brief-views"
          >
            <div className="wb-view-index">
              <Tabs.List aria-label="Brief views">
                {tabs.map(({ id, label, count }) => (
                  <Tabs.Tab
                    key={id}
                    value={id}
                    rightSection={<span className="wb-view-count wb-tabular">{count}</span>}
                  >
                    {label}
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </div>
            <div className="wb-brief-content">
              <div className="wb-view-toolbar">
                <Title order={2} tabIndex={-1} ref={viewHeading} className="wb-view-heading">
                  {currentView.label}
                </Title>
                <Menu position="bottom-start" width={215} withinPortal>
                  <Menu.Target>
                    <UnstyledButton ref={viewSelector} className="wb-view-picker">
                      <VisuallyHidden>Brief view</VisuallyHidden>
                      {currentView.label}
                      <span className="wb-view-count wb-tabular">{currentView.count}</span>
                      <IconChevronDown size={16} stroke={1.75} />
                    </UnstyledButton>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.RadioGroup value={effectiveTab} onChange={setTab}>
                      {tabs.map(({ id, label, count }) => (
                        <Menu.RadioItem key={id} value={id}>
                          <span className="wb-view-option">
                            {label}
                            <span className="wb-tabular">{count}</span>
                          </span>
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.Dropdown>
                </Menu>
                {effectiveTab !== "fyi" && (
                  <Button
                    ref={filterToggle}
                    size="sm"
                    variant={showFilters || filters.length ? "light" : "subtle"}
                    leftSection={<IconFilter size={16} stroke={1.7} />}
                    aria-expanded={showFilters}
                    aria-controls="queue-filters"
                    onClick={() => setShowFilters(!showFilters)}
                  >
                    Filters{filters.length ? ` (${filters.length})` : ""}
                  </Button>
                )}
              </div>
              {effectiveTab !== "fyi" && !showFilters && filters.length > 0 && (
                <ul className="wb-active-filters" aria-label="Applied view settings">
                  {filters.map(({ field, value, clear }) => (
                    <li key={field}>
                      <UnstyledButton
                        className="wb-filter-chip"
                        aria-label={`Remove ${field}: ${value}`}
                        onClick={() => {
                          clear();
                          filterToggle.current?.focus({ preventScroll: true });
                        }}
                      >
                        <span>
                          {field}: <strong>{value}</strong>
                        </span>
                        <IconX size={15} stroke={1.8} aria-hidden="true" />
                      </UnstyledButton>
                    </li>
                  ))}
                </ul>
              )}
              {effectiveTab !== "fyi" && showFilters && (
                <div className="wb-queue-filters" id="queue-filters">
                  {showProjectFilter && (
                    <Select
                      label="Project"
                      placeholder="All projects"
                      leftSection={<IconFolder size={16} stroke={1.7} />}
                      value={projectFilter}
                      onChange={setProjectFilter}
                      data={projectCounts.map(([value, count]) => ({ value, label: `${value} (${count})` }))}
                      searchable
                      clearable
                      nothingFoundMessage="No matching projects"
                    />
                  )}
                  <Select
                    label="Priority"
                    value={priorityFilter}
                    onChange={(v) => setPriorityFilter(v || "ALL")}
                    data={[
                      { value: "ALL", label: "All priorities" },
                      ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
                      { value: "auto", label: "Auto / unset" },
                    ]}
                  />
                  {canGroup && (
                    <Select
                      label="Group by"
                      value={groupMode}
                      onChange={(v) => setGroupMode(v === "project" ? "project" : "urgency")}
                      allowDeselect={false}
                      data={[
                        { value: "urgency", label: "Urgency" },
                        { value: "project", label: "Project" },
                      ]}
                    />
                  )}
                  {filters.length > 0 && (
                    <Button
                      variant="subtle"
                      onClick={() => {
                        for (const filter of filters) filter.clear();
                        filterToggle.current?.focus({ preventScroll: true });
                      }}
                    >
                      Clear filters
                    </Button>
                  )}
                </div>
              )}
              <Tabs.Panel value="focus">
                {firstReviews > 0 && (
                  <button className="wb-review-notice" type="button" onClick={openReviews}>
                    <IconGitPullRequest size={16} stroke={1.8} />
                    <span>
                      {firstReviews} first-time PR {firstReviews === 1 ? "review" : "reviews"} waiting
                    </span>
                    <span>Open reviews</span>
                  </button>
                )}
                <Stack gap="md">
                  {groupMode === "urgency" && <TaskSection title="Needs attention" tasks={buckets.focusNow} />}
                  {groupMode === "project" ? (
                    buckets.focusAll.length ? (
                      <ProjectAccordions tasks={buckets.focusAll} defaultOpenCount={5} />
                    ) : (
                      <EmptyState message={emptyFocus} />
                    )
                  ) : (
                    <>
                      <TaskSection
                        title="Personal priority & today"
                        tasks={buckets.focusPersonalToday}
                        subtitle="Urgent, high priority, or scheduled for today"
                      />
                      <TaskSection
                        title="Direct asks"
                        tasks={buckets.directToday}
                        subtitle="Requests from chat, email, or meetings"
                      />
                      <TaskSection title="Tracked for today" tasks={buckets.trackedToday} />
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
                              <ul className="wb-row-list">
                                {buckets.weekItems.map((t) => (
                                  <TaskRow key={t.id} task={t} />
                                ))}
                              </ul>
                            </Accordion.Panel>
                          </Accordion.Item>
                        </Accordion>
                      )}
                      {!buckets.focusAll.length && <EmptyState message={emptyFocus} />}
                    </>
                  )}
                </Stack>
              </Tabs.Panel>

              {!workOnly && (
                <Tabs.Panel value="personal">
                  <Stack gap="lg">
                    {buckets.personalTasks.length > 0 ? (
                      TIER_NAMES.map((tier) => {
                        const list = buckets.personalTasks.filter((t) => t.tier === tier);
                        return <TaskSection key={tier} title={TIER_LABEL[tier]} tasks={list} showScope={false} />;
                      })
                    ) : (
                      <EmptyState
                        message={
                          priorityFilter !== "ALL"
                            ? "No personal tasks match this priority filter."
                            : "No open personal tasks. Add one with New task or via your MCP agent."
                        }
                      />
                    )}
                    <RemindersSection reminders={b.reminders ?? []} timezone={b.timezone} />
                    <PersonalNotesSection notes={personalNotes} />
                  </Stack>
                </Tabs.Panel>
              )}

              <Tabs.Panel value="direct">
                <Stack gap="lg">
                  {!buckets.directAsks.length ? (
                    <EmptyState message="No direct requests match the current filters." />
                  ) : groupMode === "project" ? (
                    <ProjectAccordions tasks={buckets.directAsks} defaultOpenCount={5} />
                  ) : (
                    TIER_NAMES.map((tier) => {
                      const list = buckets.directAsks.filter((t) => t.tier === tier);
                      return <TaskSection key={tier} title={TIER_LABEL[tier]} tasks={list} />;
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
                                <ul className="wb-row-list">
                                  {list.map((t) => (
                                    <TaskRow key={t.id} task={t} />
                                  ))}
                                </ul>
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
                        tasks={buckets.staleItems}
                        subtitle="Quiet or possibly finished"
                      />
                      <TaskSection
                        title="Later & deferred"
                        tasks={buckets.laterItems}
                        subtitle="Low priority, scheduled later, or undated"
                      />
                    </>
                  )}
                </Stack>
              </Tabs.Panel>

              {!workOnly && (
                <Tabs.Panel value="fyi">
                  <Stack gap="lg">
                    <WaitingOnOthers items={b.waiting_on_others} />
                    <Notes notes={b.notes} />
                    {waitingAndFyiCount === 0 && <EmptyState message="No open waiting items or FYI notes right now." />}
                    <ClosedNotes items={b.closed_notes ?? []} timezone={tz} />
                  </Stack>
                </Tabs.Panel>
              )}
            </div>
          </Tabs>
        )}
        {withAgenda && (
          <aside className="wb-agenda-pane" aria-label="Agenda and refresh history">
            {b && (
              <Agenda
                meetings={b.upcoming_meetings ?? []}
                today={b.today}
                timezone={b.timezone}
                onContext={openContext}
              />
            )}
            {status}
          </aside>
        )}
      </div>
      {!workOnly && !withAgenda && (
        <Drawer
          opened={agendaOpen}
          onClose={agenda.close}
          position="right"
          size={mobile ? "100%" : "24rem"}
          title="Agenda"
          closeButtonProps={{ "aria-label": "Close agenda" }}
          classNames={{ body: "wb-agenda-sheet" }}
        >
          {b && (
            <Agenda
              meetings={b.upcoming_meetings ?? []}
              today={b.today}
              timezone={b.timezone}
              onContext={(q) => {
                agenda.close();
                openContext(q);
              }}
              showTitle={false}
            />
          )}
          {status}
        </Drawer>
      )}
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
      <ul className="wb-row-list">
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
      </ul>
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
          <ul className="wb-row-list">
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
          </ul>
        </Stack>
      ))}
    </Stack>
  );
}

function ClosedNotes({ items, timezone }: { items: ClosedNoteView[]; timezone?: string | undefined }) {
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
          <ul className="wb-row-list">
            {items.map((n) => (
              <NoteRow
                key={n.id}
                id={n.id}
                title={n.title}
                link={n.link}
                checked
                disabled={reopen.isPending}
                badge={CLOSED_NOTE_TYPE_LABEL[n.type]}
                meta={[n.who, `Completed ${day(n.closed_at, timezone)}`, n.id].filter(Boolean).join(" · ")}
                onToggle={() => reopen.mutate(n.id)}
              />
            ))}
          </ul>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
