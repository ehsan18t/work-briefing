import { Accordion, Stack } from "@mantine/core";
import type { Brief } from "../../../../shared/types";
import { EmptyState } from "../../components/EmptyState";
import { NoteRow } from "../../components/NoteRow";
import { SectionHeader } from "../../components/SectionHeader";
import { day } from "../../format";
import { CLOSED_NOTE_TYPE_LABEL, NOTE_SECTIONS } from "./constants/labels";
import { useNoteActions } from "./hooks/useNoteActions";

export function Notes({ brief, count }: { brief: Brief; count: number }) {
  const { waiting_on_others: waiting, notes, closed_notes: closed, timezone } = brief;
  const { pending, toggle } = useNoteActions();
  return (
    <Stack gap="lg">
      {!count && <EmptyState message="No open waiting items or FYI notes right now." />}
      {waiting.length > 0 && (
        <Stack gap="xs">
          <SectionHeader title="Waiting on others" count={waiting.length} />
          <ul className="wb-row-list">
            {waiting.map((n) => (
              <NoteRow
                key={n.id}
                id={n.id}
                title={n.title}
                link={n.link}
                disabled={pending}
                meta={[n.who, n.due ? `Promised ${day(n.due)}` : "", n.id].filter(Boolean).join(" · ")}
                onToggle={toggle(n.id)}
              />
            ))}
          </ul>
        </Stack>
      )}
      {NOTE_SECTIONS.filter((s) => notes[s.type]?.length).map(({ type, title, help }) => (
        <Stack key={type} gap="xs">
          <SectionHeader title={title} count={notes[type].length} subtitle={help} />
          <ul className="wb-row-list">
            {notes[type].map((n) => (
              <NoteRow
                key={n.id}
                id={n.id}
                title={n.title}
                link={n.link}
                disabled={pending}
                meta={n.id}
                onToggle={toggle(n.id)}
              />
            ))}
          </ul>
        </Stack>
      ))}
      {closed?.length > 0 && (
        <Accordion>
          <Accordion.Item value="closed">
            <Accordion.Control>Completed (last 30 days) · {closed.length}</Accordion.Control>
            <Accordion.Panel>
              <ul className="wb-row-list">
                {closed.map((n) => (
                  <NoteRow
                    key={n.id}
                    id={n.id}
                    title={n.title}
                    link={n.link}
                    checked
                    disabled={pending}
                    badge={CLOSED_NOTE_TYPE_LABEL[n.type]}
                    meta={[n.who, `Completed ${day(n.closed_at, timezone)}`, n.id].filter(Boolean).join(" · ")}
                    onToggle={toggle(n.id, true)}
                  />
                ))}
              </ul>
            </Accordion.Panel>
          </Accordion.Item>
        </Accordion>
      )}
    </Stack>
  );
}
