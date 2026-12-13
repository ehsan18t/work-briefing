import { Button, Stack, Text } from "@mantine/core";
import { IconDeviceFloppy } from "@tabler/icons-react";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { BriefSettings } from "./BriefSettings";
import { useGoogleConnectGuard } from "./hooks/useGoogleConnectGuard";
import { useGoogleOptions } from "./hooks/useGoogleOptions";
import { useSettingsForm } from "./hooks/useSettingsForm";
import { useSettingsLeaveGuard } from "./hooks/useSettingsLeaveGuard";
import { ModelSettings } from "./ModelSettings";
import { NotificationsSettings } from "./NotificationsSettings";
import { Profile } from "./Profile";
import { Projects } from "./Projects";
import styles from "./Settings.module.css";
import { Sources } from "./Sources";
import { TelegramCard } from "./TelegramCard";
import type { SettingsFormProps } from "./types/form";

export function SettingsForm(props: SettingsFormProps & { setGoogleBlocked: (blocked: boolean) => void }) {
  const { form, opts, dirty, pending, save } = useSettingsForm(props);
  const leave = useSettingsLeaveGuard(dirty || pending);
  useGoogleConnectGuard(dirty || pending, props.setGoogleBlocked);
  const { tab, defaults, needsSave } = props;
  const spaces = useGoogleOptions("spaces");
  const calendars = useGoogleOptions("calendars");
  const folders = useGoogleOptions("folders");
  return (
    <>
      {tab === "profile" && <Profile form={form} />}
      {tab === "projects" && <Projects form={form} opts={opts} spaces={spaces} />}
      {tab === "sources" && (
        <Stack gap="xl">
          <Sources form={form} opts={opts} spaces={spaces} calendars={calendars} folders={folders} />
        </Stack>
      )}
      {tab === "model" && <ModelSettings form={form} defaults={defaults} />}
      {tab === "brief" && (
        <Stack gap="xl">
          <BriefSettings form={form} />
        </Stack>
      )}
      <div hidden={tab !== "notifications"}>
        <Stack gap="xl">
          <TelegramCard />
          {tab === "notifications" && <NotificationsSettings form={form} />}
        </Stack>
      </div>
      {(dirty || pending || needsSave) && (
        <footer className={styles.saveBar}>
          <Text size="sm" c="dimmed" role="status">
            {pending ? "Saving…" : dirty ? "Unsaved changes" : "Applies on next refresh"}
          </Text>
          <Button leftSection={<IconDeviceFloppy aria-hidden />} onClick={save} loading={pending}>
            Save settings
          </Button>
        </footer>
      )}
      {leave.status === "blocked" && (
        <ConfirmDialog
          opened
          title="Leave settings?"
          confirmLabel="Leave settings"
          onClose={leave.reset}
          onConfirm={leave.proceed}
        >
          {pending
            ? "Your settings are still saving. If you leave now, your changes may be lost."
            : dirty
              ? "Leaving now will discard your unsaved changes."
              : "You have no unsaved changes."}
        </ConfirmDialog>
      )}
    </>
  );
}
