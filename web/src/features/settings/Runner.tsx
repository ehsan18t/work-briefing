import { Anchor, Badge, Button, Group, PasswordInput, Text, TextInput } from "@mantine/core";
import { IconBrandGithub, IconTrash } from "@tabler/icons-react";
import type { Me } from "../../../../shared/types";
import { HelpField } from "../../design-system/composites/layout/HelpField";
import { HostedAiRunner } from "./HostedAiRunner";
import { useRunner } from "./hooks/useRunner";
import { Section } from "./Section";

export function Runner({ m }: { m: Me }) {
  const { repo, setRepo, token, setToken, saveRunner, removeRunner } = useRunner(m.runner?.repo ?? "");
  const setup = `https://github.com/${m.upstream}/blob/main/docs/RUNNER_SETUP.md`;

  return (
    <Section
      title="Runner repository"
      description="Your copy of the project on GitHub, whose Actions run your refreshes."
      action={
        <Anchor href={setup} target="_blank" rel="noreferrer" size="sm">
          Setup guide
        </Anchor>
      }
    >
      <HostedAiRunner owner={m.user.email} />
      {m.runner && (
        <Group>
          <Badge color={m.runner.status === "ok" ? "success" : "warning"} variant="light">
            {m.runner.status === "ok" ? "connected" : "reconnect"}
          </Badge>
          <Anchor href={`https://github.com/${m.runner.repo}/actions`} target="_blank" rel="noreferrer" size="sm">
            {m.runner.repo}
          </Anchor>
          {m.runner.token_expires && (
            <Text size="xs" c="dimmed">
              token expires {m.runner.token_expires}
            </Text>
          )}
        </Group>
      )}
      <Group align="flex-end" gap="sm">
        <TextInput
          className="tw:flex-1 tw:min-w-[min(100%,12rem)]"
          label="Repository"
          placeholder="you/work-briefing"
          disabled={saveRunner.isPending}
          value={repo}
          onChange={(e) => setRepo(e.currentTarget.value)}
        />
        <div className="tw:flex-1 tw:min-w-[min(100%,14rem)]">
          <HelpField
            label="Dispatch token"
            help="Use a fine-grained token limited to this repository. Grant read and write access to Actions."
          >
            {(id) => (
              <PasswordInput
                id={id}
                disabled={saveRunner.isPending}
                value={token}
                onChange={(e) => setToken(e.currentTarget.value)}
                autoComplete="off"
              />
            )}
          </HelpField>
        </div>
        <Group gap="xs">
          <Button
            leftSection={<IconBrandGithub aria-hidden />}
            loading={saveRunner.isPending}
            disabled={!repo || !token}
            onClick={() => saveRunner.mutate()}
          >
            {m.runner ? "Replace" : "Connect"}
          </Button>
          <HostedAiRunner owner={m.user.email} />
          {m.runner && (
            <Button
              variant="light"
              leftSection={<IconTrash aria-hidden />}
              color="danger"
              loading={removeRunner.isPending}
              onClick={() => removeRunner.mutate()}
            >
              Remove
            </Button>
          )}
        </Group>
      </Group>
    </Section>
  );
}
