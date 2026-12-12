import { ActionIcon, Button, Text, Title, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";
import { IconBrandGoogle, IconMoon, IconSun } from "@tabler/icons-react";
import { Brand } from "./Brand";
import styles from "./Shell.module.css";

export function SignIn() {
  const { toggleColorScheme } = useMantineColorScheme();
  const dark = useComputedColorScheme("light") === "dark";
  return (
    <main className={styles.signIn}>
      <div className="tw:flex tw:items-center tw:justify-between">
        <Brand />
        <ActionIcon
          aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
          onClick={toggleColorScheme}
          variant="subtle"
        >
          {dark ? <IconSun size={20} /> : <IconMoon size={20} />}
        </ActionIcon>
      </div>
      <section>
        <Title order={1} className="tw:tracking-heading">
          Sign in to your workspace
        </Title>
        <Text size="sm" c="dimmed">
          Find your tasks, meetings and requests in one daily brief.
        </Text>
        <Button
          component="a"
          href="/auth/google/start?mode=signin"
          fullWidth
          mt="sm"
          leftSection={<IconBrandGoogle size={18} />}
        >
          Sign in with Google
        </Button>
        <Text size="xs" c="dimmed" ta="center">
          Access is limited to invited accounts.
        </Text>
      </section>
    </main>
  );
}
