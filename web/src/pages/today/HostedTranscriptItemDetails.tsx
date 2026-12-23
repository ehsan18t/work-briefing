import { Text } from "@mantine/core";
export function HostedTranscriptItemDetails({
  owner,
  requester,
  quote,
  due,
}: {
  owner?: string;
  requester?: string;
  quote?: string;
  due?: string | null;
}) {
  return (
    <>
      {owner && <Text size="sm">Owner: {owner}</Text>}
      {requester && <Text size="sm">Requested by: {requester}</Text>}
      {due && <Text size="sm">Due: {due}</Text>}
      {quote && <blockquote>{quote}</blockquote>}
    </>
  );
}
