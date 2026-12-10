import { ActionIcon, Menu, Tooltip, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";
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
        size={40}
        aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
        onClick={() => setColorScheme(isDark ? "light" : "dark")}
      >
        {isDark ? <IconSun size={18} stroke={1.8} /> : <IconMoon size={18} stroke={1.8} />}
      </ActionIcon>
    </Tooltip>
  );
}

const themes = [
  { value: "light", label: "Light", icon: IconSun },
  { value: "dark", label: "Dark", icon: IconMoon },
  { value: "auto", label: "System", icon: IconDeviceDesktop },
] as const;

export function ThemeMenuItems() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();

  return (
    <>
      <Menu.Label>Appearance</Menu.Label>
      <Menu.RadioGroup
        value={colorScheme}
        onChange={(value) => {
          const theme = themes.find((t) => t.value === value);
          if (theme) setColorScheme(theme.value);
        }}
      >
        {themes.map(({ value, label, icon: Icon }) => (
          <Menu.RadioItem key={value} value={value}>
            <span className="wb-theme-option">
              <Icon size={16} stroke={1.8} /> {label}
            </span>
          </Menu.RadioItem>
        ))}
      </Menu.RadioGroup>
    </>
  );
}
