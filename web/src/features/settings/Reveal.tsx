import { Alert, Button, Code, CopyButton, Stack, Text } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import type { Secret } from "./types/secret";

export function Reveal({ secret, mcpUrl, onClose }: { secret: Secret; mcpUrl: string; onClose: () => void }) {
  const { title, value } = secret;
  return (
    <ResponsiveDialog opened onClose={onClose} title={title} size="lg">
      <Stack>
        <Alert color="warning">Shown once. Copy it into your runner repository's secrets or your bot now.</Alert>
        {secret.title === "Bot key" && (
          <Text size="sm">
            MCP URL: <Code>{mcpUrl}</Code>. Send the key as <Code>Authorization: Bearer &lt;key&gt;</Code>.
          </Text>
        )}
        {secret.title === "TURSO_AUTH_TOKEN" && (
          <Text size="sm">
            TURSO_DATABASE_URL: <Code>{secret.url}</Code>. Expires {secret.expires}.
            {secret.revokeOthers ? " Every earlier token for your database has stopped working." : ""}
          </Text>
        )}
        <Code block style={{ wordBreak: "break-all", whiteSpace: "pre-wrap" }}>
          {value}
        </Code>
        <CopyButton value={value}>
          {({ copied, copy }) => (
            <Button onClick={copy} color={copied ? "success" : "accent"}>
              {copied ? "Copied" : "Copy"}
            </Button>
          )}
        </CopyButton>
      </Stack>
    </ResponsiveDialog>
  );
}
