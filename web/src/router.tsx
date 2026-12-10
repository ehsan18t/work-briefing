import { Avatar, Box, Button, Center, Loader, Menu, Paper, Stack, Text, Title, VisuallyHidden } from "@mantine/core";
import {
  IconBrandGoogle,
  IconChevronRight,
  IconInbox,
  IconLogout,
  IconSearch,
  IconSettings,
  IconStack2,
  IconSun,
} from "@tabler/icons-react";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  lazyRouteComponent,
  Outlet,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { ApiError, api, bindAccount } from "./api";
import { TaskDrawer } from "./components/TaskDrawer";
import { ThemeMenuItems, ThemeToggleIcon } from "./components/ThemeToggle";

function initials(email: string): string {
  const local = email.split("@")[0] ?? "";
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  return local.slice(0, 2).toUpperCase() || "WB";
}

const nav = [
  { to: "/", label: "Today", icon: IconSun },
  { to: "/tasks", label: "All tasks", icon: IconInbox },
  { to: "/settings", label: "Settings", icon: IconSettings },
] as const;

function Navigation({ path, mobile = false }: { path: string; mobile?: boolean }) {
  return (
    <nav className={mobile ? "wb-mobile-nav" : "wb-nav"} aria-label={mobile ? "Mobile navigation" : "Main navigation"}>
      {nav.map(({ to, label, icon: Icon }) => {
        const active = to === "/" ? path === "/" : path.startsWith(to);
        return (
          <Link
            key={to}
            to={to}
            className="wb-nav-link"
            activeOptions={{ exact: true }}
            aria-current={active ? "page" : undefined}
          >
            <span className="wb-nav-icon">
              <Icon size={21} stroke={1.7} />
            </span>
            <span>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

function Brand() {
  return (
    <Link to="/" className="wb-brand" aria-label="Work Briefing home">
      <span className="wb-brand-mark">
        <IconStack2 size={22} stroke={1.85} />
      </span>
      <span>Work Briefing</span>
    </Link>
  );
}

function AccountMenu({
  email,
  name,
  logout,
  mobile = false,
}: {
  email: string;
  name: string;
  logout: () => Promise<void>;
  mobile?: boolean;
}) {
  return (
    <Menu width={224} position={mobile ? "bottom-end" : "top-start"} offset={8} shadow="md">
      <Menu.Target>
        <button type="button" className={mobile ? "wb-mobile-account" : "wb-account"}>
          <Avatar size={34} radius="xl" className="wb-account-avatar" aria-hidden={!mobile || undefined}>
            {initials(email)}
          </Avatar>
          {mobile ? (
            <VisuallyHidden>Account and appearance</VisuallyHidden>
          ) : (
            <>
              <span className="wb-account-info">
                <strong>{name || email.split("@")[0]}</strong>
                <span>{email}</span>
              </span>
              <IconChevronRight size={14} stroke={1.8} />
            </>
          )}
        </button>
      </Menu.Target>
      <Menu.Dropdown>
        {mobile && <Menu.Label className="wb-wrap">{email}</Menu.Label>}
        <ThemeMenuItems />
        <Menu.Divider />
        <Menu.Item leftSection={<IconLogout size={16} stroke={1.8} />} onClick={logout}>
          Sign out
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function SignIn() {
  return (
    <Box className="wb-signin-bg" style={{ position: "relative" }}>
      <Box style={{ position: "absolute", top: 16, right: 16 }}>
        <ThemeToggleIcon />
      </Box>
      <Center mih="100vh" p="md">
        <Paper className="wb-card wb-signin-card" maw={440} w="100%">
          <Stack align="center" gap="lg">
            <div className="wb-brand-mark wb-brand-mark-lg">
              <IconStack2 size={31} stroke={1.8} />
            </div>
            <Stack align="center" gap={8}>
              <Title order={1} className="wb-page-title">
                Work Briefing
              </Title>
              <Text c="dimmed" size="sm" ta="center" lh={1.6}>
                A daily brief of requests and priorities from mail, chat, meetings, GitHub, and Jira.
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
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { id: openTaskId } = rootRoute.useSearch();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  if (me.data) bindAccount(me.data.user.email);

  if (me.isPending)
    return (
      <Center mih="100dvh" role="status" aria-label="Loading workspace">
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
  const { email, name } = me.data.user;
  const page = nav.find(({ to }) => (to === "/" ? path === "/" : path.startsWith(to)))?.label ?? "Refresh details";

  return (
    <div className="wb-shell">
      <a className="wb-skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="wb-sidebar">
        <Brand />
        <div className="wb-sidebar-navigation">
          <Text component="p" className="wb-nav-label">
            Workspace
          </Text>
          <Navigation path={path} />
        </div>
        <div className="wb-sidebar-footer">
          <AccountMenu email={email} name={name} logout={logout} />
        </div>
      </aside>
      <header className="wb-header">
        <div className="wb-header-inner">
          <div className="wb-breadcrumb">
            <Link to="/">Workspace</Link>
            <IconChevronRight size={14} stroke={1.7} aria-hidden="true" />
            <span>{page}</span>
          </div>
          <div className="wb-mobile-brand">
            <Brand />
          </div>
          <div className="wb-header-actions">
            <Link to="/tasks" className="wb-search-link" aria-label="Search tasks">
              <IconSearch size={18} stroke={1.8} />
              <span>Search tasks</span>
            </Link>
            <div className="wb-desktop-theme">
              <ThemeToggleIcon />
            </div>
            <div className="wb-mobile-profile">
              <AccountMenu email={email} name={name} logout={logout} mobile />
            </div>
          </div>
        </div>
      </header>
      <main className="wb-main" id="main-content" tabIndex={-1}>
        <Outlet />
      </main>
      <Navigation path={path} mobile />
      {openTaskId && (
        <TaskDrawer
          key={openTaskId}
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
    </div>
  );
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  validateSearch: (s: Record<string, unknown>): { id?: string } =>
    typeof s.id === "string" && /^[TFLW]-\d+$/.test(s.id) ? { id: s.id } : {},
  component: Shell,
});

const todayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: lazyRouteComponent(() => import("./pages/Today"), "TodayPage"),
});

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tasks",
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: "active" | "closed" | "all" } => ({
    ...(typeof s.q === "string" && s.q ? { q: s.q } : {}),
    ...(s.status === "closed" || s.status === "all" || s.status === "active" ? { status: s.status } : {}),
  }),
  component: lazyRouteComponent(() => import("./pages/Tasks"), "TasksPage"),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (s: Record<string, unknown>): { tab?: string } => (typeof s.tab === "string" ? { tab: s.tab } : {}),
  component: lazyRouteComponent(() => import("./pages/Settings"), "SettingsPage"),
});

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: lazyRouteComponent(() => import("./pages/Run"), "RunPage"),
});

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
