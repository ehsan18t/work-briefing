import {
  ActionIcon,
  type MantineColorScheme,
  SegmentedControl,
  Tooltip,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { IconDeviceDesktop, IconMoon, IconSun } from "@tabler/icons-react";

/** One-click light/dark toggle for the sign-in screen. */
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

export function AppearanceControl() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();

  return (
    <section className="wb-account-appearance">
      <p className="wb-account-label">Appearance</p>
      <SegmentedControl<MantineColorScheme>
        aria-label="Appearance"
        className="wb-appearance-control"
        value={colorScheme}
        onChange={setColorScheme}
        size="xs"
        fullWidth
        withItemsBorders={false}
        data={themes.map(({ value, label, icon: Icon }) => ({
          value,
          label: (
            <span className="wb-theme-option">
              <Icon aria-hidden="true" size={15} stroke={1.8} /> {label}
            </span>
          ),
        }))}
      />
    </section>
  );
}
