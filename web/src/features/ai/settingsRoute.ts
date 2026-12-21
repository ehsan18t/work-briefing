import type { AiSettingsResponse } from "../../../../shared/ai_settings_api";

// Keep a requested detail reachable during loading/errors on narrow screens, but never
// advertise the settings section in navigation without a successful capability response.
export function aiSettingsRoute(
  requested: boolean,
  result: { isPending: boolean; isError: boolean; data?: AiSettingsResponse | undefined },
) {
  const { isError, isPending, data } = result;
  const view = data?.settings;
  const available = !!(
    !isError &&
    data?.capabilities.configuration &&
    view &&
    (data.capabilities.key_write || view.connections.some((c) => !c.deleted) || view.presets.some((p) => !p.deleted))
  );
  const detail = requested && (isPending || isError || available);
  return { detail, showLink: available };
}
