import { Alert, Loader } from "@mantine/core";
import { IconArrowLeft, IconChevronRight } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { Connections } from "../features/settings/Connections";
import { settingSections, useSettings } from "../features/settings/hooks/useSettings";
import styles from "../features/settings/Settings.module.css";
import { SettingsForm } from "../features/settings/SettingsForm";

export function Settings() {
  const { selected, search, me, settings, back, index, googleBlocked, setGoogleBlocked } = useSettings();
  const tab = selected?.value ?? "profile";
  return (
    <div className={styles.page}>
      <PageHeader title="Settings" />
      <div className={styles.layout} data-detail={selected ? true : undefined}>
        <nav ref={index} className={styles.nav} aria-label="Settings sections">
          {settingSections.map(({ label, value }) => (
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
              defaults={settings.data.defaults}
              version={settings.data.version}
              needsSave={me.data?.settings_saved === false || Boolean(settings.data.invalid)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
