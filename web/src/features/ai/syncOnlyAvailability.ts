import type { AiSettingsResponse } from "../../../../shared/ai_settings_api";

// Preserve the Today shortcut gate independently of Settings navigation.
export function showSyncOnlyShortcut(result: {
  isPending: boolean;
  isError: boolean;
  data?: AiSettingsResponse | undefined;
}) {
  const { isError, data } = result;
  const view = data?.settings;
  return !!(
    !isError &&
    data?.capabilities.configuration &&
    view &&
    (data.capabilities.key_write || view.connections.some((c) => !c.deleted) || view.presets.some((p) => !p.deleted))
  );
}
