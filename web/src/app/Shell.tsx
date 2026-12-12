import { Button, Center, Loader, Stack, Text, Title } from "@mantine/core";
import { Notifications, notificationsStore } from "@mantine/notifications";
import { Link, Outlet } from "@tanstack/react-router";
import { ApiError } from "../api";
import { CommandPalette } from "../components/CommandPalette";
import { ContextDrawer } from "../components/ContextDrawer";
import { TaskDrawer } from "../components/TaskDrawer";
import { scopeWasSaved, workNotices } from "./hooks/presentation";
import { useShell } from "./hooks/useShell";
import { Navigation } from "./Navigation";
import styles from "./Shell.module.css";
import { SignIn } from "./SignIn";

export function Shell() {
  const shell = useShell();
  const { me, workOnly, allowed, openTaskId, activeContext } = shell;
  if (me.isPending)
    return (
      <Center mih="100dvh" role="status" aria-label="Loading workspace">
        <Loader size="sm" />
      </Center>
    );
  if (me.error instanceof ApiError && me.error.status === 401) return <SignIn />;
  if (me.error)
    return (
      <Center mih="100dvh" p="md">
        <Stack align="center" gap="sm" maw={420}>
          <Title order={1}>Connection problem</Title>
          <Text size="sm" c="dimmed" ta="center">
            {workOnly ? "Could not reach the server." : me.error.message}
          </Text>
          <Button onClick={shell.retry}>Try again</Button>
        </Stack>
      </Center>
    );
  return (
    <div className={styles.shell} data-work-only={workOnly || undefined}>
      <Notifications
        className={styles.notifications}
        position="top-right"
        store={workOnly ? workNotices : notificationsStore}
      />
      <a className={styles.skip} href="#main-content">
        Skip to content
      </a>
      <Navigation
        user={me.data.user}
        workOnly={workOnly}
        logout={shell.logout}
        openSearch={shell.openSearch}
        toggleScope={shell.toggleScope}
      />
      <main className={styles.main} id="main-content" tabIndex={-1}>
        {workOnly && !scopeWasSaved() && (
          <Text role="alert" mb="sm">
            Work only is active here, but your browser couldn’t save it. Stop sharing before reloading or switching
            tabs.
          </Text>
        )}
        {allowed ? (
          <Outlet />
        ) : (
          <Stack align="flex-start" gap="sm">
            <Title order={1}>Hidden in work-only mode</Title>
            <Text>Only work tasks are shown while presenting.</Text>
            <Link to="/">Go to Today</Link>
          </Stack>
        )}
      </main>
      {allowed && openTaskId && <TaskDrawer key={openTaskId} id={openTaskId} onClose={shell.closeTask} />}
      {activeContext && (
        <ContextDrawer
          query={activeContext}
          timezone={me.data.timezone}
          onClose={shell.closeContext}
          onSelectTask={shell.selectTask}
        />
      )}
      <CommandPalette opened={shell.paletteOpen} onClose={shell.closeSearch} onOpenContext={shell.openContext} />
    </div>
  );
}
