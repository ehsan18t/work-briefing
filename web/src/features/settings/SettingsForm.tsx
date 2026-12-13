import { Button, Group, Radio, Stack, Text } from "@mantine/core";
import { IconDeviceFloppy } from "@tabler/icons-react";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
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
  const settings = useSettingsForm(props);
  const { form, opts, dirty, pending, save, conflict, comparing, comparison } = settings;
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
      {(dirty || pending || needsSave || conflict) && (
        <footer className={styles.saveBar}>
          <Text size="sm" c="dimmed" role="status">
            {conflict
              ? "Settings changed"
              : pending
                ? "Saving…"
                : dirty
                  ? "Unsaved changes"
                  : "Applies on next refresh"}
          </Text>
          <Button
            leftSection={!conflict && <IconDeviceFloppy aria-hidden />}
            onClick={save}
            loading={pending || comparing}
          >
            {conflict ? "Compare changes" : "Save settings"}
          </Button>
        </footer>
      )}
      {comparison && leave.status !== "blocked" && (
        <ResponsiveDialog opened onClose={settings.close} title="Compare settings">
          <Stack>
            <Text size="sm">
              Only your edits that differ from saved version {comparison.version} are shown. Other saved changes stay in
              place. Lists are replaced as a whole.
            </Text>
            {comparison.changes.length === 0 && <Text>No edits to reapply.</Text>}
            {comparison.changes.map((change, index) => (
              <div key={change.path} className="tw:wrap-anywhere">
                <Text fw={600}>{change.path}</Text>
                <Text size="sm">Your draft: {change.mine}</Text>
                <Text size="sm">Saved: {change.latest}</Text>
                {change.overlap && (
                  <Radio.Group
                    label={`Both changed. Which ${change.path} value should the draft use?`}
                    value={settings.choices[index] ?? ""}
                    onChange={(value) => settings.choose(index, value)}
                  >
                    <Group>
                      <Radio value="mine" label="Use mine" />
                      <Radio value="saved" label="Keep saved" />
                    </Group>
                  </Radio.Group>
                )}
              </div>
            ))}
            {settings.outdated ? (
              <Text role="alert">Settings changed again. Close and compare again.</Text>
            ) : (
              <Text size="sm">Reapply updates your draft only. Review it before saving.</Text>
            )}
            <Group justify="flex-end">
              <Button variant="default" data-autofocus onClick={settings.close}>
                Keep editing
              </Button>
              <Button
                variant="outline"
                color="danger"
                disabled={settings.outdated}
                onClick={() => settings.resolve(false)}
              >
                Discard my draft
              </Button>
              {comparison.changes.length > 0 && (
                <Button disabled={settings.outdated || settings.undecided} onClick={() => settings.resolve(true)}>
                  Reapply edits
                </Button>
              )}
            </Group>
          </Stack>
        </ResponsiveDialog>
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
