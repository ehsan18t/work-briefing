import {
  ActionIcon,
  Center,
  type MantineColorScheme,
  SegmentedControl,
  Tooltip,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-react";

/** One-click light/dark toggle button for the header and sign-in screen. */
export function ThemeToggleIcon() {
  const { setColorScheme } = useMantineColorScheme();
  const computed = useComputedColorScheme("light", { getInitialValueInEffect: true });
  const isDark = computed === "dark";

  return (
    <Tooltip label={isDark ? "Switch to light theme" : "Switch to dark theme"}>
      <ActionIcon
        variant="subtle"
        color="gray"
        size="md"
        aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
        onClick={() => setColorScheme(isDark ? "light" : "dark")}
      >
        {isDark ? <IconSun size={18} stroke={1.8} /> : <IconMoon size={18} stroke={1.8} />}
      </ActionIcon>
    </Tooltip>
  );
}

/** Three-way Light / Dark / System switcher for the sidebar footer. */
export function ThemeSwitcher() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();

  return (
    <SegmentedControl
      fullWidth
      size="xs"
      value={colorScheme}
      onChange={(v) => setColorScheme(v as MantineColorScheme)}
      aria-label="Color theme"
      data={[
        {
          value: "light",
          label: (
            <Center style={{ gap: 4 }}>
              <IconSun size={13} stroke={1.9} />
              <span>Light</span>
            </Center>
          ),
        },
        {
          value: "dark",
          label: (
            <Center style={{ gap: 4 }}>
              <IconMoon size={13} stroke={1.9} />
              <span>Dark</span>
            </Center>
          ),
        },
        {
          value: "auto",
          label: (
            <Center style={{ gap: 4 }}>
              <IconDeviceDesktop size={13} stroke={1.9} />
              <span>Auto</span>
            </Center>
          ),
        },
      ]}
    />
  );
}
