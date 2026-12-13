import { Anchor, Stack, Text } from "@mantine/core";
import { parseNoteBlocks } from "./markdown";
import type { NoteInline, NoteMarkdownProps } from "./types/context";

function renderSpans(spans: NoteInline[]) {
  return spans.map((span) => {
    if (span.kind === "bold") return <strong key={span.id}>{span.text}</strong>;
    if (span.kind === "link") {
      return (
        <Anchor key={span.id} href={span.href} target="_blank" rel="noreferrer" size="xs">
          {span.label}
        </Anchor>
      );
    }
    return <span key={span.id}>{span.text}</span>;
  });
}

export function NoteMarkdown({ body }: NoteMarkdownProps) {
  const blocks = parseNoteBlocks(body);
  return (
    <Stack gap="xs" className="tw:min-w-0">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          return (
            <Text key={block.id} size="xs" fw={600} mt={index > 0 ? 4 : 0} className="tw:wrap-anywhere">
              {block.text}
            </Text>
          );
        }
        if (block.kind === "paragraph") {
          return (
            <Text key={block.id} size="xs" lh={1.5} className="tw:wrap-anywhere">
              {renderSpans(block.spans)}
            </Text>
          );
        }
        return (
          <ul key={block.id} className="tw:m-0 tw:pl-4 tw:grid tw:gap-1 tw:list-disc">
            {block.items.map((item) => (
              <li key={item.id} className="tw:text-caption tw:leading-relaxed tw:wrap-anywhere">
                {item.owner && <strong className="tw:font-semibold">{item.owner}: </strong>}
                {renderSpans(item.spans)}
              </li>
            ))}
          </ul>
        );
      })}
    </Stack>
  );
}
