import {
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
import { IconExternalLink, IconFileText, IconVideo } from "@tabler/icons-react";
import { parseChecklist } from "../../../shared/checklist";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { useContextDrawer } from "../features/context/hooks/useContextDrawer";
import { MeetingCard } from "../features/context/MeetingCard";
import type { ContextDrawerProps } from "../features/context/types/context";
import { day, meetingTime, PRIORITY_META } from "../format";
import { EmptyState } from "./EmptyState";
import { SectionHeader } from "./SectionHeader";

export function ContextDrawer(props: ContextDrawerProps) {
  const { timezone = "UTC", onClose, onSearchByTitle } = props;
  const {
    isMeeting,
    heading,
    subtitle,
    event,
    seriesMeetings,
    data: d,
    isPending,
    error,
    openTask,
  } = useContextDrawer(props);

  const hasContent = Boolean(
    d &&
      (d.open_tasks.length ||
        d.waiting_on_others.length ||
        seriesMeetings.length ||
        d.meetings.length ||
        d.upcoming_meetings.length ||
        d.personal_notes.length ||
        d.notes.length ||
        d.recently_closed_tasks.length ||
        event?.series_docs.length),
  );

  const relatedTitle = isMeeting
    ? seriesMeetings.length > 0 && event?.project
      ? `Related in ${event.project}`
      : seriesMeetings.length > 0
        ? "Related meetings"
        : "Related past meetings"
    : "Past meetings & decisions";

  return (
    <Drawer
      opened
      onClose={onClose}
      closeButtonProps={{ "aria-label": isMeeting ? "Close meeting context" : "Close context and memory" }}
      position="right"
      size="min(100%,36rem)"
      classNames={{ content: "tw:bg-surface", header: "tw:bg-surface tw:border-b tw:border-rule" }}
      title={
        <span className="tw:grid tw:gap-1 tw:font-semibold">
          {heading}
          <span className="tw:font-normal tw:text-body tw:text-muted tw:line-clamp-2">{subtitle}</span>
        </span>
      }
    >
      {isPending && <Loader size="sm" mt="md" aria-label={`Loading ${heading.toLowerCase()}`} />}
      {error && (
        <div className="tw:mt-4">
          <LoadError title="Context unavailable" message={error.message} />
        </div>
      )}
      {d && (
        <Stack gap="lg" pt="md">
          {event && (
            <Paper p="sm" radius="md" className="wb-surface-subtle">
              <Stack gap="xs">
                <div className="tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-2">
                  <Text size="xs" c="dimmed" className="wb-tabular">
                    {[
                      event.day ? day(event.day, timezone) : "",
                      event.start ? meetingTime(event.start, event.end, timezone, event.all_day) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <Group gap={6} wrap="wrap">
                    {event.project && (
                      <Badge size="xs" variant="light" color="accent">
                        {event.project}
                      </Badge>
                    )}
                    {event.rsvp === "needsAction" && (
                      <Badge size="xs" variant="light" color="warning">
                        Needs RSVP
                      </Badge>
                    )}
                    {event.rsvp === "tentative" && (
                      <Badge size="xs" variant="light" color="neutral">
                        Tentative
                      </Badge>
                    )}
                  </Group>
                </div>

                {(event.meet_link || event.link || event.series_docs.length > 0) && (
                  <div className="tw:flex tw:flex-wrap tw:items-center tw:gap-x-4 tw:gap-y-1">
                    {event.meet_link && (
                      <Anchor
                        href={event.meet_link}
                        target="_blank"
                        rel="noreferrer"
                        className="tw:inline-flex tw:items-center tw:gap-1 tw:shrink-0 tw:whitespace-nowrap tw:text-caption tw:font-medium tw:min-h-target"
                      >
                        <IconVideo size={15} aria-hidden /> Join Meet
                      </Anchor>
                    )}
                    {event.link && (
                      <Anchor
                        href={event.link}
                        target="_blank"
                        rel="noreferrer"
                        className="tw:inline-flex tw:items-center tw:gap-1 tw:shrink-0 tw:whitespace-nowrap tw:text-caption tw:font-medium tw:min-h-target"
                      >
                        Calendar <IconExternalLink size={14} aria-hidden />
                      </Anchor>
                    )}
                    {event.series_docs.map((doc) => (
                      <Anchor
                        key={doc.file_id}
                        href={doc.link}
                        target="_blank"
                        rel="noreferrer"
                        className="tw:inline-flex tw:items-center tw:gap-1 tw:max-w-full tw:text-caption tw:font-medium tw:min-h-target"
                      >
                        <IconFileText size={14} aria-hidden className="tw:shrink-0" />
                        <span className="tw:truncate">{doc.title}</span>
                        <IconExternalLink size={13} aria-hidden className="tw:shrink-0" />
                      </Anchor>
                    ))}
                  </div>
                )}
              </Stack>
            </Paper>
          )}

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
                  onClick={openTask(t.id)}
                >
                  <Stack gap={3}>
                    <Group gap={6} wrap="wrap">
                      <Text size="sm" fw={500}>
                        {t.title}
                      </Text>
                      {t.priority && (
                        <Badge size="xs" variant="light" color={PRIORITY_META[t.priority]?.color ?? "neutral"}>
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

          {seriesMeetings.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Previous in this series" count={seriesMeetings.length} />
              {seriesMeetings.map((m) => (
                <MeetingCard key={m.file_id} meeting={m} timezone={timezone} />
              ))}
            </Stack>
          )}

          {d.meetings.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title={relatedTitle} count={d.meetings.length} />
              {d.meetings.map((m) => (
                <MeetingCard key={m.file_id} meeting={m} timezone={timezone} />
              ))}
            </Stack>
          )}

          {d.upcoming_meetings.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Upcoming meetings" count={d.upcoming_meetings.length} />
              {d.upcoming_meetings.map((m) => (
                <Paper key={m.id} p="xs" radius="md" className="wb-surface-subtle">
                  <div className="tw:flex tw:items-center tw:justify-between tw:gap-3">
                    <Stack gap={1} className="tw:min-w-0 tw:grow">
                      <Text size="sm" fw={500} truncate>
                        {m.title}
                      </Text>
                      <Text size="xs" c="dimmed" className="wb-tabular">
                        {day(m.day, timezone)} · {meetingTime(m.start, m.end, timezone, m.all_day)}
                      </Text>
                    </Stack>
                    {(m.meet_link || m.link) && (
                      <Anchor
                        href={m.meet_link || m.link}
                        target="_blank"
                        rel="noreferrer"
                        className="tw:inline-flex tw:items-center tw:gap-1 tw:shrink-0 tw:whitespace-nowrap tw:text-caption tw:font-medium tw:min-h-target"
                      >
                        {m.meet_link ? "Meet" : "Open"} <IconExternalLink size={14} aria-hidden />
                      </Anchor>
                    )}
                  </div>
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
                        <Text size="xs" c="dimmed" className="wb-mono tw:shrink-0">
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
              <Divider color="var(--wb-rule)" />
              <Stack gap="xs">
                <SectionHeader title="Recently completed (30d)" count={d.recently_closed_tasks.length} />
                {d.recently_closed_tasks.map((t) => (
                  <UnstyledButton key={t.id} type="button" style={{ textAlign: "left" }} onClick={openTask(t.id)}>
                    <Text size="xs" c="dimmed">
                      ✓ {t.title} ({t.id})
                    </Text>
                  </UnstyledButton>
                ))}
              </Stack>
            </>
          )}

          {!hasContent && (
            <EmptyState
              message={
                isMeeting
                  ? "No stored commitments, past series notes, or related meetings for this event yet."
                  : `No stored tasks, meetings, or notes match "${subtitle}".`
              }
            />
          )}

          {isMeeting && onSearchByTitle && (
            <Button variant="default" onClick={onSearchByTitle}>
              Search all workspace context by title
            </Button>
          )}
        </Stack>
      )}
    </Drawer>
  );
}
