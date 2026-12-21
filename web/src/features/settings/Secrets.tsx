import { Badge, Button, Code, Group, Text } from "@mantine/core";
import { IconBan, IconKey, IconPower, IconRefresh } from "@tabler/icons-react";
import type { Me } from "../../../../shared/types";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { soon, when } from "../../format";
import { CopyUrlButton } from "./CopyUrlButton";
import { useSecrets } from "./hooks/useSecrets";
import { Reveal } from "./Reveal";
import { Section } from "./Section";
import styles from "./Settings.module.css";

export function Secrets({ m }: { m: Me }) {
  const tz = m.timezone;
  const { jobKey, botKey, disableBot, dbToken, reveal, close, confirmation, setConfirmation, confirm } = useSecrets();
  return (
    <>
      {reveal && <Reveal secret={reveal} mcpUrl={m.mcp_url} onClose={close} />}
      {confirmation && (
        <ConfirmDialog
          opened
          title={confirmation === "revoke" ? "Revoke all database tokens?" : "Turn bot access off?"}
          confirmLabel={confirmation === "revoke" ? "Revoke all and create token" : "Turn off"}
          onClose={() => setConfirmation(null)}
          onConfirm={confirm}
        >
          {confirmation === "revoke"
            ? "This revokes earlier database tokens. Use New token to keep them working. Revoke all is blocked when hosted transcript recovery needs your database credentials. If it succeeds, update TURSO_AUTH_TOKEN before refreshing."
            : "The current key stops working now. Create a key to turn it on again."}
        </ConfirmDialog>
      )}
      <Section
        title="Runner secrets"
        description="In the runner repository, open Settings → Secrets and variables → Actions to add these values."
      >
        <dl className={styles.secrets}>
          <div>
            <dt>
              <Code>BRIEFING_API_URL</Code>
            </dt>
            <dd>{m.app_url}</dd>
            <dd>
              <CopyUrlButton url={m.app_url} />
            </dd>
          </div>
          <div>
            <dt>
              <Code>BRIEFING_JOB_KEY</Code>
            </dt>
            <dd>{m.keys.job_key_at ? `Created ${when(m.keys.job_key_at, tz)}` : "Not created"}</dd>
            <dd>
              <Button
                variant="light"
                leftSection={m.keys.job_key_at ? <IconRefresh aria-hidden /> : <IconKey aria-hidden />}
                loading={jobKey.isPending}
                onClick={() => jobKey.mutate()}
              >
                {m.keys.job_key_at ? "Rotate" : "Create"}
              </Button>
            </dd>
          </div>
          <div>
            <dt>
              <Code>TURSO_DATABASE_URL</Code> <Code>TURSO_AUTH_TOKEN</Code>
            </dt>
            <dd>
              {m.keys.db_token_at ? `Last revealed ${when(m.keys.db_token_at, tz)}` : "Not revealed"}
              {m.keys.db_token_expires && (
                <Text size="xs" c={soon(m.keys.db_token_expires) ? "danger" : "dimmed"}>
                  expires {m.keys.db_token_expires}
                </Text>
              )}
            </dd>
            <dd>
              <Group gap="xs">
                <Button
                  variant="light"
                  leftSection={<IconKey aria-hidden />}
                  loading={dbToken.isPending}
                  onClick={() => dbToken.mutate(false)}
                >
                  New token
                </Button>
                <Button
                  variant="light"
                  color="danger"
                  leftSection={<IconBan aria-hidden />}
                  loading={dbToken.isPending}
                  onClick={() => setConfirmation("revoke")}
                >
                  Revoke all
                </Button>
              </Group>
            </dd>
          </div>
        </dl>
        <details className={styles.providers}>
          <summary>GitHub, Jira and Gemini secrets</summary>
          <Text size="sm" c="dimmed">
            Use your own credentials as described in the setup guide.
          </Text>
          <dl>
            <dt>GitHub</dt>
            <dd>
              <Code>BRIEFING_GITHUB_TOKEN</Code>
            </dd>
            <dt>Jira</dt>
            <dd>
              <Code>JIRA_API_TOKEN</Code> and <Code>JIRA_SITE</Code>, or <Code>JIRA_SITES_JSON</Code> for multiple sites
            </dd>
            <dt>Gemini</dt>
            <dd>
              <Code>GEMINI_API_KEY</Code>
            </dd>
          </dl>
        </details>
      </Section>

      <Section title="Bot (MCP)" description="One URL for any MCP client that can send a bearer header.">
        <Group gap="xs" wrap="nowrap">
          <Code style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{m.mcp_url}</Code>
          <CopyUrlButton url={m.mcp_url} />
        </Group>
        <Group gap="xs">
          <Badge color={m.keys.bot_key_at ? "success" : "neutral"} variant="light">
            {m.keys.bot_key_at ? "on" : "off"}
          </Badge>
          <Text size="sm">
            {m.keys.bot_key_at ? `Key created ${when(m.keys.bot_key_at, tz)}` : "No key: bots cannot connect"}
          </Text>
          <Button
            variant="light"
            leftSection={m.keys.bot_key_at ? <IconRefresh aria-hidden /> : <IconKey aria-hidden />}
            loading={botKey.isPending}
            onClick={() => botKey.mutate()}
          >
            {m.keys.bot_key_at ? "Rotate key" : "Create key"}
          </Button>
          {m.keys.bot_key_at && (
            <Button
              variant="light"
              color="danger"
              leftSection={<IconPower aria-hidden />}
              loading={disableBot.isPending}
              onClick={() => setConfirmation("disable")}
            >
              Turn off
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed">
          The bot sends the key as <Code>Authorization: Bearer &lt;key&gt;</Code>; it never goes in the URL. Rotating or
          turning off stops the old key on its next request.
        </Text>
      </Section>
    </>
  );
}
