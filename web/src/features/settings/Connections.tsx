import { Badge, Button, Group, Stack, Text } from "@mantine/core";
import { IconBrandGoogle, IconUnlink } from "@tabler/icons-react";
import type { Me } from "../../../../shared/types";
import { useGoogleConnection } from "./hooks/useGoogleConnection";
import { RunHistory } from "./RunHistory";
import { Runner } from "./Runner";
import { Secrets } from "./Secrets";
import { Section } from "./Section";

export function Connections({ m, googleBlocked }: { m: Me; googleBlocked: boolean }) {
  const disconnect = useGoogleConnection();
  const action = m.google.status === "connected" ? "Reconnect Google" : "Connect Google";
  return (
    <Stack gap="xl">
      <Section
        title="Google"
        description="Read-only access to the sources you turned on. The website keeps the grant; refreshes get short-lived tokens."
      >
        <Group>
          <Badge color={m.google.status === "connected" ? "success" : "warning"} variant="light">
            {m.google.status.replace("_", " ")}
          </Badge>
          {m.google.email && <Text size="sm">{m.google.email}</Text>}
        </Group>
        <Group gap="xs">
          {googleBlocked ? (
            <Button disabled leftSection={<IconBrandGoogle aria-hidden />}>
              {action}
            </Button>
          ) : (
            <Button component="a" href="/auth/google/start?mode=connect" leftSection={<IconBrandGoogle aria-hidden />}>
              {action}
            </Button>
          )}
          {m.google.status !== "disconnected" && (
            <Button
              variant="light"
              color="danger"
              leftSection={<IconUnlink aria-hidden />}
              loading={disconnect.isPending}
              onClick={() => disconnect.mutate()}
            >
              Disconnect
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed">
          {googleBlocked
            ? `Google uses your saved sources. Once your changes are saved, choose ${action}.`
            : "Turn sources on or off under Sources first: the connection asks only for the scopes they need."}
        </Text>
      </Section>

      <Runner m={m} />
      <Secrets m={m} />
      <RunHistory tz={m.timezone} />
    </Stack>
  );
}
