import {
  Avatar,
  Box,
  Button,
  Center,
  Loader,
  Paper,
  Popover,
  Stack,
  Text,
  Title,
  Tooltip,
  UnstyledButton,
  VisuallyHidden,
} from "@mantine/core";
import { useHotkeys } from "@mantine/hooks";
import { Notifications, notificationsStore } from "@mantine/notifications";
import {
  IconBrandGoogle,
  IconInbox,
  IconLogout,
  IconSearch,
  IconSettings,
  IconStack2,
  IconSun,
  IconWallet,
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
import { useEffect, useState } from "react";
import { ApiError, api, bindAccount } from "./api";
import { CommandPalette } from "./components/CommandPalette";
import { ContextDrawer } from "./components/ContextDrawer";
import { NewTask } from "./components/NewTask";
import { TaskDrawer } from "./components/TaskDrawer";
import { AppearanceControl, ThemeToggleIcon } from "./components/ThemeToggle";
import { scopeWasSaved, setScopeMode, useScopeMode, workNotices } from "./presentation";

function initials(email: string): string {
  const local = email.split("@")[0] ?? "";
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  return local.slice(0, 2).toUpperCase() || "WB";
}

const nav = [
  { to: "/", label: "Today", icon: IconSun },
  { to: "/tasks", label: "All tasks", icon: IconInbox },
  { to: "/money", label: "Money", icon: IconWallet },
  { to: "/settings", label: "Settings", icon: IconSettings },
] as const;

function isWorkRoute(path?: string) {
  return path === "/" || path === "/tasks" || path === "/tasks/";
}

function Navigation({ path, mobile = false }: { path: string; mobile?: boolean }) {
  const workOnly = useScopeMode() === "work";
  return (
    <nav className={mobile ? "wb-mobile-nav" : "wb-nav"} aria-label={mobile ? "Mobile navigation" : "Main navigation"}>
      {nav
        .filter(({ to }) => !workOnly || isWorkRoute(to))
        .map(({ to, label, icon: Icon }) => {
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

function AccountPopover({ email, name, logout }: { email: string; name: string; logout: () => Promise<void> }) {
  const avatarName = initials(email);
  return (
    <Popover width={288} position="bottom-end" offset={8} radius="md" shadow="md" trapFocus returnFocus>
      <Popover.Target>
        <button type="button" className="wb-account">
          <Avatar size={30} radius="xl" className="wb-account-avatar">
            {avatarName}
          </Avatar>
          <VisuallyHidden>Account and appearance</VisuallyHidden>
        </button>
      </Popover.Target>
      <Popover.Dropdown className="wb-account-popover">
        <div className="wb-account-identity">
          <Avatar aria-hidden="true" size={36} radius="xl" className="wb-account-avatar">
            {avatarName}
          </Avatar>
          <div className="wb-account-person">
            {name && <strong>{name}</strong>}
            <span>{email}</span>
          </div>
        </div>
        <AppearanceControl />
        <UnstyledButton className="wb-account-signout" onClick={logout}>
          <IconLogout aria-hidden="true" size={17} stroke={1.8} />
          Sign out
        </UnstyledButton>
      </Popover.Dropdown>
    </Popover>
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
  const workOnly = useScopeMode() === "work";
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [contextQuery, setContextQuery] = useState<string | null>(null);
  const { id: openTaskId, ctx: routeContext } = rootRoute.useSearch();
  const path = useRouterState({ select: (s) => s.location.pathname });
  // During a pending navigation the mounted route can still be the previous one.
  // Do not mount an Outlet unless both its actual match and its destination are safe.
  const matched = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const allowed = !workOnly || (isWorkRoute(path) && isWorkRoute(matched));
  const q = useRouterState({ select: (s) => (s.location.search as { q?: string }).q });
  useEffect(() => {
    // Old links may contain mixed-view search text. Never render it while the
    // replace is pending (Tasks also ignores q in work-only mode).
    if (workOnly && (routeContext || q)) {
      void navigate({
        to: ".",
        search: (prev) => {
          const { ctx: _ctx, q: _q, ...rest } = prev as { ctx?: string; q?: string };
          return rest;
        },
        replace: true,
        resetScroll: false,
      });
    }
  }, [workOnly, routeContext, q, navigate]);
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  useHotkeys([["mod+K", () => setPaletteOpen((o) => !o)]]);
  if (me.data) bindAccount(me.data.user.email);
  const activeContext = !workOnly && (contextQuery ?? routeContext);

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
              {workOnly ? "Could not reach the server." : `Could not reach the server: ${me.error.message}`}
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
  return (
    <div className="wb-shell" data-work-only={workOnly || undefined}>
      <Notifications position="top-right" store={workOnly ? workNotices : notificationsStore} />
      <a className="wb-skip-link" href="#main-content">
        Skip to content
      </a>
      <header className="wb-header">
        <div className="wb-header-inner">
          <Brand />
          <Navigation path={path} />
          <div className="wb-header-actions">
            {(workOnly || path !== "/") && (
              <Button
                size="compact-sm"
                variant={workOnly ? "light" : "subtle"}
                onClick={() => setScopeMode(workOnly ? "all" : "work")}
              >
                {workOnly ? "Exit work only" : "Work only"}
              </Button>
            )}
            <Tooltip label="Search or add (Ctrl+K)">
              <button
                type="button"
                className="wb-search-link"
                aria-label="Search or add (Ctrl+K)"
                onClick={() => setPaletteOpen(true)}
              >
                <IconSearch size={18} stroke={1.8} />
              </button>
            </Tooltip>
            <NewTask />
            {!workOnly && <AccountPopover email={email} name={name} logout={logout} />}
          </div>
        </div>
      </header>
      <div className="wb-work-area">
        <main className="wb-main" id="main-content" tabIndex={-1}>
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
        {allowed && openTaskId && (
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
      <Navigation path={path} mobile />
      {activeContext && (
        <ContextDrawer
          query={activeContext}
          timezone={me.data.timezone}
          onClose={() => {
            setContextQuery(null);
            if (routeContext) {
              navigate({
                to: ".",
                search: (prev) => {
                  const { ctx: _ctx, ...rest } = prev;
                  return rest;
                },
                replace: true,
                resetScroll: false,
              });
            }
          }}
          onSelectTask={(id) => {
            setContextQuery(null);
            navigate({
              to: ".",
              search: (prev) => {
                const { ctx: _ctx, ...rest } = prev;
                return { ...rest, id };
              },
              resetScroll: false,
            });
          }}
        />
      )}
      <CommandPalette
        opened={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onOpenContext={(q) => setContextQuery(q)}
      />
    </div>
  );
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  validateSearch: (s: Record<string, unknown>): { id?: string; ctx?: string } => ({
    ...(typeof s.id === "string" && /^[TFLW]-\d+$/.test(s.id) ? { id: s.id } : {}),
    ...(typeof s.ctx === "string" && s.ctx.trim() ? { ctx: s.ctx.trim() } : {}),
  }),
  component: Shell,
});

const TODAY_TABS = new Set(["focus", "personal", "direct", "reviews", "tracked", "later", "fyi"]);

const todayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (s: Record<string, unknown>): { tab?: string } =>
    typeof s.tab === "string" && TODAY_TABS.has(s.tab) ? { tab: s.tab } : {},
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

const MONEY_TABS = new Set(["overview", "transactions", "bills", "people", "accounts"]);

const moneyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/money",
  validateSearch: (s: Record<string, unknown>): { tab?: string; month?: string } => ({
    ...(typeof s.tab === "string" && MONEY_TABS.has(s.tab) ? { tab: s.tab } : {}),
    ...(typeof s.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s.month) ? { month: s.month } : {}),
  }),
  component: lazyRouteComponent(() => import("./pages/Money"), "MoneyPage"),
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
  routeTree: rootRoute.addChildren([todayRoute, tasksRoute, moneyRoute, settingsRoute, runRoute]),
  context: { queryClient: undefined as unknown as QueryClient },
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
