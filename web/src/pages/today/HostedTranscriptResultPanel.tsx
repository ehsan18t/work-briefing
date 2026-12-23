import { Button, Stack, Text, Title } from "@mantine/core";
import { HostedTranscriptItemDetails } from "./HostedTranscriptItemDetails";
import { useHostedTranscriptResult } from "./hooks/useHostedTranscriptResult";

// Only mounted in the open, owner-scoped run dialog. No content in storage or query cache.
export function HostedTranscriptResultPanel({ owner, run }: { owner: string; run: string | null }) {
  const { result, state, load } = useHostedTranscriptResult(owner, run);
  return (
    <Stack gap="xs">
      <Button variant="default" loading={state === "loading"} onClick={load}>
        {run ? "View transcript result" : "View latest completed transcript result"}
      </Button>
      {state === "unavailable" && (
        <Text size="sm" role="status">
          No verified transcript result is available here. No new run was started.
        </Text>
      )}
      {result && (
        <section aria-label="Transcript result">
          <Stack gap="xs">
            <Title order={3}>{result.source_title}</Title>
            <Text size="xs" c="dimmed">
              Source revision: {result.source_revision}
            </Text>
            <Text size="sm">This extraction is for your review. It does not update your tasks or meeting context.</Text>
            <Title order={4}>Summary</Title>
            <Text>{result.summary}</Text>
            {result.decisions.length > 0 && (
              <>
                <Title order={4}>Decisions</Title>
                <ul>
                  {result.decisions.map(({ id, value: s }) => (
                    <li key={id}>{s}</li>
                  ))}
                </ul>
              </>
            )}
            {result.my_action_items.length > 0 && (
              <>
                <Title order={4}>My action items</Title>
                <ul>
                  {result.my_action_items.map(({ id, value: a }) => (
                    <li key={id}>
                      <Text>{a.task}</Text>
                      <HostedTranscriptItemDetails {...a} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {result.waiting_on_others.length > 0 && (
              <>
                <Title order={4}>Waiting on others</Title>
                <ul>
                  {result.waiting_on_others.map(({ id, value: a }) => (
                    <li key={id}>
                      <Text>{a.item}</Text>
                      <HostedTranscriptItemDetails {...a} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {result.open_questions.length > 0 && (
              <>
                <Title order={4}>Open questions</Title>
                <ul>
                  {result.open_questions.map(({ id, value: s }) => (
                    <li key={id}>{s}</li>
                  ))}
                </ul>
              </>
            )}
          </Stack>
        </section>
      )}
    </Stack>
  );
}
