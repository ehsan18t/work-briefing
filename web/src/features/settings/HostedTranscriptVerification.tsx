import { Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { useHostedTranscriptVerification } from "./hooks/useHostedTranscriptVerification";

export function HostedTranscriptVerification({ owner, enabled }: { owner: string; enabled: boolean }) {
  const v = useHostedTranscriptVerification(owner, enabled);
  return (
    <Stack gap="xs">
      <TextInput
        label="Google Docs transcript"
        description="Paste one document ID or its exact Google Docs /edit link. This checks eligibility and does not run AI."
        value={v.input}
        onChange={(e) => v.change(e.currentTarget.value)}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        disabled={!enabled || v.working}
        error={v.invalid ? "Enter one document ID or a plain Google Docs /edit link." : undefined}
      />
      <Group gap="xs">
        <Button
          type="button"
          variant="default"
          disabled={!v.canVerify || v.working}
          loading={v.working}
          onClick={v.verify}
        >
          Verify transcript
        </Button>
        <Text size="sm" role="status">
          {v.result === "verified"
            ? "Transcript verified. It can appear in Today when transcript AI is available."
            : v.result === "not_verifiable"
              ? "Transcript could not be verified."
              : ""}
        </Text>
      </Group>
    </Stack>
  );
}
