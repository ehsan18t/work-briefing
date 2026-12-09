import { AppShell, Burger, Button, Center, Group, Loader, NavLink, Stack, Text, Title } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconChecklist, IconListDetails, IconLogout, IconSettings, IconSun } from "@tabler/icons-react";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { ApiError, api, bindAccount } from "./api";
import { RunPage } from "./pages/Run";
import { SettingsPage } from "./pages/Settings";
import { TasksPage } from "./pages/Tasks";
import { TodayPage } from "./pages/Today";

function SignIn() {
  return (
    <Center h="100vh" p="md">
      <Stack align="center" gap="md" maw={420}>
        <IconChecklist size={48} />
        <Title order={2}>Work briefing</Title>
        <Text c="dimmed" ta="center">
          Your work requests from mail, chat, meetings, GitHub and Jira, ranked into one daily brief.
        </Text>
        <Button component="a" href="/auth/google/start?mode=signin" size="md">
          Sign in with Google
        </Button>
        <Text size="xs" c="dimmed" ta="center">
          A proof of concept for invited accounts.
        </Text>
      </Stack>
    </Center>
  );
}

function Shell() {
  const [opened, { toggle, close }] = useDisclosure();
  const qc = useQueryClient();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  if (me.data) bindAccount(me.data.user.email);

  if (me.isPending)
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  if (me.error instanceof ApiError && me.error.status === 401) return <SignIn />;
  if (me.error)
    return (
      <Center h="100vh">
        <Stack align="center">
          <Text>Could not reach the server: {me.error.message}</Text>
          <Button onClick={() => me.refetch()}>Try again</Button>
        </Stack>
      </Center>
    );

  const logout = async () => {
    await api.logout().catch(() => undefined);
    qc.clear();
    window.location.href = "/";
  };
  const nav = [
    { to: "/", label: "Today", icon: IconSun },
    { to: "/tasks", label: "All tasks", icon: IconListDetails },
    { to: "/settings", label: "Settings", icon: IconSettings },
  ] as const;

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{ width: 220, breakpoint: "sm", collapsed: { mobile: !opened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="xs">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <IconChecklist size={22} />
            <Text fw={700}>Work briefing</Text>
          </Group>
          <Text size="sm" c="dimmed" visibleFrom="sm">
            {me.data.user.email}
          </Text>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm">
        <Stack gap={4} style={{ flex: 1 }}>
          {nav.map((n) => (
            <NavLink
              key={n.to}
              component={Link}
              to={n.to}
              label={n.label}
              leftSection={<n.icon size={18} />}
              active={n.to === "/" ? path === "/" : path.startsWith(n.to)}
              onClick={close}
            />
          ))}
        </Stack>
        <NavLink label="Sign out" leftSection={<IconLogout size={18} />} onClick={logout} />
      </AppShell.Navbar>
      <AppShell.Main>
        <Outlet />
      </AppShell.Main>
    </AppShell>
  );
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: Shell });

const todayRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: TodayPage });

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: "active" | "closed" | "all"; id?: string } => ({
    ...(typeof s.q === "string" && s.q ? { q: s.q } : {}),
    ...(s.status === "closed" || s.status === "all" || s.status === "active" ? { status: s.status } : {}),
    ...(typeof s.id === "string" && /^[TFLW]-\d+$/.test(s.id) ? { id: s.id } : {}),
  }),
  component: TasksPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (s: Record<string, unknown>): { tab?: string } => (typeof s.tab === "string" ? { tab: s.tab } : {}),
  component: SettingsPage,
});

const runRoute = createRoute({ getParentRoute: () => rootRoute, path: "/runs/$runId", component: RunPage });

export const router = createRouter({
  routeTree: rootRoute.addChildren([todayRoute, tasksRoute, settingsRoute, runRoute]),
  context: { queryClient: undefined as unknown as QueryClient },
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
