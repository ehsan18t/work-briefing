import {
  Avatar,
  type MantineColorScheme,
  Popover,
  SegmentedControl,
  UnstyledButton,
  useMantineColorScheme,
} from "@mantine/core";
import { IconLogout, IconSelector } from "@tabler/icons-react";
import styles from "./Shell.module.css";
import type { AccountProps } from "./types/navigation";

export function Account({ user: { name, email }, logout }: AccountProps) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  return (
    <Popover width={276} offset={8} radius="md" shadow="md" trapFocus returnFocus>
      <Popover.Target>
        <UnstyledButton className={styles.account} aria-label="Account and appearance">
          <Avatar color="accent" size={26} radius="xl" name={name || email.split("@")[0] || email} />
          <span>{name || email}</span>
          <IconSelector size={18} aria-hidden />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown className={styles.menu}>
        <div>
          <strong>{name}</strong>
          <div className="tw:text-muted tw:text-caption">{email}</div>
        </div>
        <div>
          <div className="tw:mb-2">Appearance</div>
          <SegmentedControl<MantineColorScheme>
            aria-label="Appearance"
            fullWidth
            value={colorScheme}
            onChange={setColorScheme}
            data={[
              { value: "light", label: "Light" },
              { value: "dark", label: "Dark" },
              { value: "auto", label: "System" },
            ]}
          />
        </div>
        <UnstyledButton className={styles.signout} onClick={logout}>
          <IconLogout size={18} aria-hidden />
          Sign out
        </UnstyledButton>
      </Popover.Dropdown>
    </Popover>
  );
}
