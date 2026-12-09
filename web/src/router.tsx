import {
  AppShell,
  Avatar,
  Box,
  Burger,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  NavLink,
  Paper,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import {
  IconBrandGoogle,
  IconChecklist,
  IconListDetails,
  IconLogout,
  IconSettings,
  IconSun,
} from "@tabler/icons-react";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  Outlet,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { ApiError, api, bindAccount } from "./api";
import { TaskDrawer } from "./components/TaskDrawer";
import { ThemeSwitcher, ThemeToggleIcon } from "./components/ThemeToggle";
import { RunPage } from "./pages/Run";
import { SettingsPage } from "./pages/Settings";
import { TasksPage } from "./pages/Tasks";
import { TodayPage } from "./pages/Today";

function initials(email: string): string {
  const local = email.split("@")[0] ?? "";
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  return local.slice(0, 2).toUpperCase() || "WB";
}

function SignIn() {
  return (
    <Box className="wb-signin-bg" style={{ position: "relative" }}>
      <Box style={{ position: "absolute", top: 16, right: 16 }}>
        <ThemeToggleIcon />
      </Box>
      <Center mih="100vh" p="md">
        <Paper p="xl" radius="lg" className="wb-card" maw={420} w="100%">
          <Stack align="center" gap="md">
            <div className="wb-brand-mark wb-brand-mark-lg">
              <IconChecklist size={28} stroke={2} />
            </div>
            <Stack align="center" gap={6}>
              <Title order={2}>Work briefing</Title>
              <Text c="dimmed" size="sm" ta="center" lh={1.55}>
                Your work requests from mail, chat, meetings, GitHub and Jira, ranked into one daily brief.
              </Text>
            </Stack>
            <Button
              component="a"
              href="/auth/google/start?mode=signin"
              size="md"
              fullWidth
              mt="xs"
              leftSection={<IconBrandGoogle size={18} stroke={2} />}
            >
              Sign in with Google
            </Button>
            <Text size="xs" c="dimmed" ta="center">
              Private workspace for invited accounts.
            </Text>
          </Stack>
        </Paper>
      </Center>
    </Box>
  );
}

function Shell() {
  const [opened, { toggle, close }] = useDisclosure();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { id: openTaskId } = rootRoute.useSearch();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  if (me.data) bindAccount(me.data.user.email);

  if (me.isPending)
    return (
      <Center h="100vh">
        <Loader size="sm" />
      </Center>
    );
  if (me.error instanceof ApiError && me.error.status === 401) return <SignIn />;
  if (me.error)
    return (
      <Center h="100vh" p="md">
        <Paper p="lg" radius="lg" className="wb-card" maw={420} w="100%">
          <Stack align="center" gap="sm">
            <Title order={4}>Connection problem</Title>
            <Text size="sm" c="dimmed" ta="center">
              Could not reach the server: {me.error.message}
            </Text>
            <Button size="sm" onClick={() => me.refetch()}>
              Try again
            </Button>
          </Stack>
        </Paper>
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
      navbar={{ width: 228, breakpoint: "sm", collapsed: { mobile: !opened } }}
      padding={{ base: "md", sm: "lg" }}
    >
      <AppShell.Header className="wb-header" withBorder={false}>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Link to="/" style={{ textDecoration: "none", color: "inherit" }}>
              <Group gap={10} wrap="nowrap">
                <div className="wb-brand-mark">
                  <IconChecklist size={16} stroke={2.2} />
                </div>
                <Text fw={650} size="sm" style={{ letterSpacing: "-0.015em" }}>
                  Work briefing
                </Text>
              </Group>
            </Link>
          </Group>
          <Group gap="xs" wrap="nowrap">
            <ThemeToggleIcon />
            <Group gap={8} wrap="nowrap" visibleFrom="sm" pl={4}>
              <Avatar size={26} radius="xl" color="brand" variant="light">
                {initials(me.data.user.email)}
              </Avatar>
              <Text size="xs" fw={500} c="dimmed">
                {me.data.user.email}
              </Text>
            </Group>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm" className="wb-sidebar" withBorder={false}>
        <Stack gap={4} style={{ flex: 1 }}>
          {nav.map((n) => (
            <NavLink
              key={n.to}
              component={Link}
              to={n.to}
              label={n.label}
              leftSection={<n.icon size={17} stroke={1.8} />}
              active={n.to === "/" ? path === "/" : path.startsWith(n.to)}
              variant="light"
              onClick={close}
            />
          ))}
        </Stack>
        <Stack gap="xs">
          <ThemeSwitcher />
          <Divider color="var(--wb-border)" />
          <NavLink label="Sign out" leftSection={<IconLogout size={17} stroke={1.8} />} onClick={logout} c="dimmed" />
        </Stack>
      </AppShell.Navbar>
      <AppShell.Main className="wb-main">
        <Outlet />
      </AppShell.Main>
      {openTaskId && (
        <TaskDrawer
          id={openTaskId}
          onClose={() =>
            navigate({
              to: ".",
              search: (prev) => {
                const { id: _id, ...rest } = prev;
                return rest;
              },
              replace: true,
              resetScroll: false,
            })
          }
        />
      )}
    </AppShell>
  );
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  validateSearch: (s: Record<string, unknown>): { id?: string } =>
    typeof s.id === "string" && /^[TFLW]-\d+$/.test(s.id) ? { id: s.id } : {},
  component: Shell,
});

const todayRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: TodayPage });

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: "active" | "closed" | "all" } => ({
    ...(typeof s.q === "string" && s.q ? { q: s.q } : {}),
    ...(s.status === "closed" || s.status === "all" || s.status === "active" ? { status: s.status } : {}),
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
