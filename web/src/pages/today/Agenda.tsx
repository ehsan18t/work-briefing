import { ActionIcon, Button, Group, Text, Title, Tooltip, UnstyledButton, VisuallyHidden } from "@mantine/core";
import { IconBrain, IconCalendarEvent, IconChevronDown, IconExternalLink, IconVideo } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { ContextDrawer } from "../../components/ContextDrawer";
import { meetingTime } from "../../format";
import { useAgenda } from "./hooks/useAgenda";
import styles from "./Today.module.css";
import type { AgendaData } from "./types/brief";

export function Agenda({ brief, children }: { brief: AgendaData | undefined; children: ReactNode }) {
  const { expanded, toggle, days, next, nextTime, contextFor, selected, closeContext, selectTask, searchContext } =
    useAgenda(brief);
  return (
    <aside className={styles.agenda} aria-label="Agenda and refresh history">
      <UnstyledButton
        className={styles.upNext}
        aria-controls="agenda-contents"
        aria-expanded={expanded}
        onClick={toggle}
      >
        <IconCalendarEvent size={19} stroke={1.8} aria-hidden className="tw:shrink-0 tw:text-accent" />
        <VisuallyHidden>Agenda</VisuallyHidden>
        {next && <span className="tw:shrink-0 tw:text-caption tw:font-semibold tw:tabular-nums">{nextTime}</span>}
        <span className="tw:truncate tw:grow">
          {next?.title ?? (brief ? "No upcoming meetings" : "Refresh history")}
        </span>
        <IconChevronDown size={18} stroke={1.8} aria-hidden className="tw:shrink-0 tw:text-muted" />
      </UnstyledButton>
      <div id="agenda-contents" className={styles.calendar} data-expanded={expanded}>
        {brief && (
          <>
            <div className={styles.toolbar}>
              <Title order={2} className="tw:tracking-tight">
                Agenda
              </Title>
              <Text size="xs" c="dimmed">
                Next 4 days
              </Text>
            </div>
            {days.length ? (
              <>
                {days.map(({ date, heading, list }) => (
                  <section key={date}>
                    <Title order={3} size="sm" mb="sm">
                      {heading}
                    </Title>
                    <ol className="tw:p-0 tw:m-0 tw:list-none">
                      {list.map((m) => (
                        <li key={m.id} className={styles.meeting} data-next={m === next}>
                          <Text
                            size="xs"
                            fw={500}
                            c={m === next ? "var(--wb-accent)" : "dimmed"}
                            className="tw:tabular-nums"
                          >
                            {meetingTime(m.start, m.end, brief.timezone, m.all_day)}
                          </Text>
                          <Text size="sm" fw={600} mt={2}>
                            {m.title}
                          </Text>
                          {m.rsvp === "needsAction" && (
                            <Text size="xs" c="var(--wb-warning)">
                              Needs RSVP
                            </Text>
                          )}
                          {m.rsvp === "tentative" && (
                            <Text size="xs" c="dimmed">
                              Tentative
                            </Text>
                          )}
                          <Group gap={0} className="tw:-ml-3">
                            {m.meet_link && (
                              <Button
                                variant="subtle"
                                component="a"
                                href={m.meet_link}
                                target="_blank"
                                rel="noreferrer"
                                leftSection={<IconVideo size={18} aria-hidden stroke={1.8} />}
                              >
                                Join
                              </Button>
                            )}
                            <Tooltip label="Meeting context">
                              <ActionIcon
                                variant="subtle"
                                color="neutral"
                                aria-label={`Meeting context for ${m.title}`}
                                onClick={contextFor(m.id)}
                              >
                                <IconBrain aria-hidden size={18} stroke={1.8} />
                              </ActionIcon>
                            </Tooltip>
                            {m.link && (
                              <Tooltip label="Open in Google Calendar">
                                <ActionIcon
                                  variant="subtle"
                                  color="neutral"
                                  component="a"
                                  href={m.link}
                                  target="_blank"
                                  rel="noreferrer"
                                  aria-label={`Open ${m.title} in Google Calendar`}
                                >
                                  <IconExternalLink aria-hidden size={18} stroke={1.8} />
                                </ActionIcon>
                              </Tooltip>
                            )}
                          </Group>
                        </li>
                      ))}
                    </ol>
                  </section>
                ))}
                <Text size="xs" c="dimmed">
                  Times in {brief.timezone}
                </Text>
              </>
            ) : (
              <Text size="sm" c="dimmed">
                No upcoming meetings.
              </Text>
            )}
          </>
        )}
        {children}
      </div>
      {selected && (
        <ContextDrawer
          eventId={selected.id}
          fallbackTitle={selected.title}
          timezone={brief?.timezone}
          onClose={closeContext}
          onSelectTask={selectTask}
          onSearchByTitle={searchContext}
        />
      )}
    </aside>
  );
}
