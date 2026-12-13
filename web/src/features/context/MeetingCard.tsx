import { Anchor, Button, Collapse, Paper, Stack, Text } from "@mantine/core";
import { IconChevronDown, IconChevronUp, IconExternalLink } from "@tabler/icons-react";
import { day } from "../../format";
import { useMeetingCard } from "./hooks/useMeetingCard";
import { cleanMeetingTitle } from "./markdown";
import { NoteMarkdown } from "./NoteMarkdown";
import type { MeetingCardProps } from "./types/context";

export function MeetingCard({ meeting, timezone }: MeetingCardProps) {
  const { notesOpen, toggleNotes } = useMeetingCard(meeting);
  const title = cleanMeetingTitle(meeting.title);
  const noteLabel = meeting.note_tab?.kind === "quick" ? "Quick notes" : "Full notes";
  return (
    <Paper p="sm" radius="md" className="wb-surface-subtle">
      <Stack gap="xs">
        <div className="tw:flex tw:items-start tw:justify-between tw:gap-3">
          <div className="tw:min-w-0 tw:grow">
            <Text size="sm" fw={600} className="tw:wrap-anywhere">
              {title}
            </Text>
            {meeting.date && (
              <Text size="xs" c="dimmed" className="wb-tabular">
                {day(meeting.date, timezone)} · {meeting.date}
              </Text>
            )}
          </div>
          <Anchor
            href={meeting.link}
            target="_blank"
            rel="noreferrer"
            className="tw:inline-flex tw:items-center tw:gap-1 tw:shrink-0 tw:whitespace-nowrap tw:text-caption tw:font-medium tw:min-h-target"
          >
            Doc <IconExternalLink size={14} aria-hidden />
          </Anchor>
        </div>

        {meeting.summary && (
          <Text size="xs" lh={1.5} className="tw:wrap-anywhere">
            {meeting.summary}
          </Text>
        )}

        {meeting.decisions.length > 0 && (
          <Stack gap={3}>
            <Text size="xs" fw={600} c="dimmed">
              Decisions
            </Text>
            <ul className="tw:m-0 tw:pl-4 tw:grid tw:gap-1 tw:list-disc">
              {meeting.decisions.map((dec) => (
                <li key={dec} className="tw:text-caption tw:leading-relaxed tw:wrap-anywhere">
                  {dec}
                </li>
              ))}
            </ul>
          </Stack>
        )}

        {meeting.my_action_items.length > 0 && (
          <Stack gap={3}>
            <Text size="xs" fw={600} c="dimmed">
              Your commitments
            </Text>
            <ul className="tw:m-0 tw:pl-4 tw:grid tw:gap-1 tw:list-disc">
              {meeting.my_action_items.map((a) => (
                <li key={`${a.task}-${a.requester}`} className="tw:text-caption tw:leading-relaxed tw:wrap-anywhere">
                  {a.task}
                  {a.requester ? ` (${a.requester})` : ""}
                  {a.due ? ` · due ${day(a.due, timezone)}` : ""}
                </li>
              ))}
            </ul>
          </Stack>
        )}

        {meeting.waiting_on_others.length > 0 && (
          <Stack gap={3}>
            <Text size="xs" fw={600} c="dimmed">
              Waiting on others
            </Text>
            <ul className="tw:m-0 tw:pl-4 tw:grid tw:gap-1 tw:list-disc">
              {meeting.waiting_on_others.map((w) => (
                <li key={`${w.owner}-${w.item}`} className="tw:text-caption tw:leading-relaxed tw:wrap-anywhere">
                  {w.owner ? <strong className="tw:font-semibold">{w.owner}: </strong> : null}
                  {w.item}
                  {w.due ? ` · due ${day(w.due, timezone)}` : ""}
                </li>
              ))}
            </ul>
          </Stack>
        )}

        {meeting.open_questions.length > 0 && (
          <Stack gap={3}>
            <Text size="xs" fw={600} c="dimmed">
              Open questions
            </Text>
            <ul className="tw:m-0 tw:pl-4 tw:grid tw:gap-1 tw:list-disc">
              {meeting.open_questions.map((q) => (
                <li key={q} className="tw:text-caption tw:leading-relaxed tw:wrap-anywhere">
                  {q}
                </li>
              ))}
            </ul>
          </Stack>
        )}

        {meeting.note_tab && (
          <div className="tw:border-t tw:border-rule tw:pt-1">
            <Button
              variant="subtle"
              color="neutral"
              aria-expanded={notesOpen}
              onClick={toggleNotes}
              className="tw:-ml-3"
              rightSection={
                notesOpen ? <IconChevronUp size={15} aria-hidden /> : <IconChevronDown size={15} aria-hidden />
              }
            >
              {notesOpen ? `Hide ${noteLabel.toLowerCase()}` : `Show ${noteLabel.toLowerCase()}`}
            </Button>
            <Collapse expanded={notesOpen}>
              <div className="tw:mt-2 tw:border-l-2 tw:border-rule tw:pl-3">
                <NoteMarkdown body={meeting.note_tab.body} />
              </div>
            </Collapse>
          </div>
        )}
      </Stack>
    </Paper>
  );
}
