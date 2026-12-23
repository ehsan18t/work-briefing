import { Alert, Anchor, Loader } from "@mantine/core";
import { IconArrowLeft, IconChevronRight } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { ApiError } from "../api";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { AiSettingsPanel } from "../features/ai/AiSettingsPanel";
import { Connections } from "../features/settings/Connections";
import { useSettings } from "../features/settings/hooks/useSettings";
import styles from "../features/settings/Settings.module.css";
import { SettingsForm } from "../features/settings/SettingsForm";

export function Settings() {
  const { ai, sections, selected, search, me, settings, back, index, googleBlocked, setGoogleBlocked } = useSettings();
  const tab = selected?.value ?? "profile";
  return (
    <div className={styles.page}>
      <PageHeader title="Settings" />
      <div className={styles.layout} data-detail={selected ? true : undefined}>
        <nav ref={index} className={styles.nav} aria-label="Settings sections">
          {sections.map(({ label, value }) => (
            <Link
              key={value}
              data-section={value}
              className={styles.link}
              to="/settings"
              search={{ ...search, tab: value }}
              data-current={tab === value || undefined}
            >
              {label}
              <IconChevronRight size={16} aria-hidden />
            </Link>
          ))}
        </nav>
        <div className={styles.content}>
          <Link ref={back} to="/settings" search={search} className={styles.back}>
            <IconArrowLeft size={16} aria-hidden />
            All settings
          </Link>
          {tab === "ai" &&
            (me.error ? (
              <LoadError
                title="Account unavailable"
                message="Could not load the current account."
                onRetry={() => me.refetch()}
              />
            ) : ai.error ? (
              <LoadError
                title="AI settings unavailable"
                message={
                  ai.error instanceof ApiError && ai.error.status === 404
                    ? "This Worker does not serve the AI settings endpoint. Check that the web app and Worker are on the same release."
                    : "Could not read AI settings. Retry. If this persists, ask your instance owner to check the Worker connection and Control database migrations."
                }
                onRetry={() => ai.refetch()}
              />
            ) : ai.isPending ? (
              <Loader size="sm" role="status" aria-label="Loading AI settings" />
            ) : ai.data?.capabilities?.configuration === false ? (
              <Alert title="AI connections setup" color="accent">
                Provider settings are turned off on this Worker. Once set up, you can save multiple named keys for the
                same provider and order them in presets. The instance owner can enable configuration with
                AI_SETTINGS_CONFIG=enabled and configure a separate AI_SETTINGS_KEY_V1 secret. This does not enable runs
                or spending. See the{" "}
                <Anchor
                  href="https://github.com/ehsan18t/work-briefing/blob/main/docs/CREDENTIALS_SETUP.md#ai-connections-and-presets-configuration-only"
                  target="_blank"
                  rel="noreferrer"
                >
                  AI connections setup guide
                </Anchor>
                .
              </Alert>
            ) : !ai.data?.settings ? (
              <LoadError
                title="AI settings unavailable"
                message="Unexpected settings response. Check the Worker version."
                onRetry={() => ai.refetch()}
              />
            ) : (
              me.data && (
                <AiSettingsPanel
                  key={me.data.user.email}
                  owner={me.data.user.email}
                  view={ai.data.settings}
                  catalog={ai.data.catalog}
                  writable={ai.data.capabilities.key_write}
                />
              )
            ))}
          <div hidden={tab === "ai"}>
            {me.error && (
              <LoadError title="Account unavailable" message={me.error.message} onRetry={() => me.refetch()} />
            )}
            {(me.isPending || (settings.isPending && !me.error && tab !== "connections")) && <Loader size="sm" />}
            {settings.error && (
              <LoadError
                title="Settings unavailable"
                message={settings.error.message}
                onRetry={() => settings.refetch()}
              />
            )}
            {settings.data?.invalid && (
              <Alert color="danger" title="Your saved settings could not be read" mb="md">
                {settings.data.invalid} The form and brief are using defaults. Saving replaces your saved settings, so
                check every section first.
              </Alert>
            )}
            <div hidden={tab !== "connections"}>
              {me.data && <Connections key={me.data.user.email} m={me.data} googleBlocked={googleBlocked} />}
            </div>
            {settings.data && (
              <SettingsForm
                key={me.data?.user.email}
                setGoogleBlocked={setGoogleBlocked}
                tab={tab}
                initial={settings.data.settings}
                version={settings.data.version}
                needsSave={me.data?.settings_saved === false || Boolean(settings.data.invalid)}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
