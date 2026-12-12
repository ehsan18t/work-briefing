import { Badge, Button, Code, CopyButton, Group, Loader, Stack, Text } from "@mantine/core";
import { IconCheck, IconCopy, IconSend, IconUnlink } from "@tabler/icons-react";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import { useTelegram } from "./hooks/useTelegram";
import { Section } from "./Section";

export function TelegramCard() {
  const { tg, conn, genCode, linkCode, test, unlink } = useTelegram();
  return (
    <Section
      title="Telegram bot"
      description="Receive meeting alerts, digests, timed reminders, and run /ai text or voice capture in a private chat."
    >
      {tg.isPending && <Loader size="sm" />}
      {tg.error && (
        <LoadError title="Could not load Telegram status" message={tg.error.message} onRetry={() => tg.refetch()} />
      )}
      {conn && (
        <>
          <Group gap="xs" wrap="wrap">
            <Badge color={conn.connected ? "success" : "warning"} variant="light">
              {conn.connected ? "Connected" : "Not linked"}
            </Badge>
            {conn.connected && (
              <Text size="sm" c="dimmed">
                {[conn.first_name, conn.username ? `@${conn.username}` : "", `chat ${conn.chat_id}`]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            )}
          </Group>
          {conn.connected ? (
            <Group gap="xs">
              <Button
                variant="light"
                leftSection={<IconSend aria-hidden />}
                loading={test.isPending}
                onClick={() => test.mutate()}
              >
                Send test message
              </Button>
              <Button
                variant="light"
                color="danger"
                leftSection={<IconUnlink aria-hidden />}
                loading={unlink.isPending}
                onClick={() => unlink.mutate()}
              >
                Disconnect
              </Button>
            </Group>
          ) : (
            <Stack gap="xs">
              <Group gap="xs" wrap="wrap">
                <Button loading={genCode.isPending} disabled={!conn.bot_configured} onClick={() => genCode.mutate()}>
                  {linkCode ? "Regenerate link code" : "Generate link code"}
                </Button>
                {linkCode && (
                  <Button variant="default" loading={tg.isFetching} onClick={() => tg.refetch()}>
                    Check connection
                  </Button>
                )}
              </Group>
              {!conn.bot_configured && (
                <Text size="xs" c="dimmed">
                  TELEGRAM_BOT_TOKEN is not configured on this Worker yet.
                </Text>
              )}
              {linkCode && (
                <Stack gap={6}>
                  <Text size="xs" c="dimmed">
                    Open a private chat with your bot and send this one-time command (valid for 15 minutes):
                  </Text>
                  <Group gap="xs" wrap="wrap">
                    <Code>{linkCode.command}</Code>
                    <CopyButton value={linkCode.command}>
                      {({ copied, copy }) => (
                        <Button
                          variant="light"
                          leftSection={copied ? <IconCheck aria-hidden /> : <IconCopy aria-hidden />}
                          onClick={copy}
                        >
                          {copied ? "Copied" : "Copy command"}
                        </Button>
                      )}
                    </CopyButton>
                    {linkCode.deep_link && (
                      <Button variant="light" component="a" href={linkCode.deep_link} target="_blank" rel="noreferrer">
                        Open in Telegram
                      </Button>
                    )}
                  </Group>
                </Stack>
              )}
            </Stack>
          )}
        </>
      )}
    </Section>
  );
}
