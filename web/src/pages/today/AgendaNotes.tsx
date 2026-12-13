import { Anchor, Button, Drawer, Loader, Text } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { EmptyState } from "../../components/EmptyState";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import type { useAgenda } from "./hooks/useAgenda";

export function AgendaNotes({
  title,
  notes,
  onClose,
  onSearch,
}: {
  title: string;
  notes: ReturnType<typeof useAgenda>["notes"];
  onClose: () => void;
  onSearch: () => void;
}) {
  return (
    <Drawer
      opened
      onClose={onClose}
      closeButtonProps={{ "aria-label": "Close linked meeting notes" }}
      position="right"
      size="min(100%,34rem)"
      classNames={{ content: "tw:bg-surface", header: "tw:bg-surface tw:border-b tw:border-rule" }}
      title={
        <span className="tw:grid tw:gap-1 tw:font-semibold">
          Linked meeting notes
          <span className="tw:font-normal tw:text-body tw:text-muted tw:line-clamp-2">{title}</span>
        </span>
      }
    >
      <div className="tw:grid tw:gap-4 tw:pt-4 tw:*:min-w-0">
        {notes.isPending && <Loader size="sm" aria-label="Loading linked notes" />}
        {notes.error && <LoadError title="Notes unavailable" message={notes.error.message} />}
        {notes.isSuccess && !notes.data.notes.length && <EmptyState message="No linked notes yet." />}
        {notes.isSuccess &&
          notes.data.notes.map((note) => (
            <article key={note.link} className="tw:grid tw:gap-2 tw:border-b tw:border-rule tw:pb-4">
              <header className="tw:flex tw:items-center tw:justify-between tw:gap-2">
                <Text size="sm" fw={600}>
                  {note.kind === "quick" ? "Quick notes" : "Full notes"} · {note.date}
                </Text>
                <Anchor
                  href={note.link}
                  target="_blank"
                  rel="noreferrer"
                  className="tw:inline-flex tw:items-center tw:gap-1 tw:shrink-0 tw:min-h-target"
                >
                  Open doc <IconExternalLink size={16} aria-hidden />
                </Anchor>
              </header>
              <Text size="sm" className="tw:whitespace-pre-wrap tw:wrap-anywhere">
                {note.body}
              </Text>
            </article>
          ))}
        <Button variant="default" onClick={onSearch}>
          Search all context by title
        </Button>
      </div>
    </Drawer>
  );
}
