import { Anchor, Group, NativeSelect, Text, Title } from "@mantine/core";
import { IconArrowUpRight, IconLayersSubtract } from "@tabler/icons-react";
import { schemes, states, widths } from "./constants/controls";
import { usePlayground } from "./hooks/usePlayground";
import styles from "./Playground.module.css";
import { ReferenceForm } from "./reference/ReferenceForm";

export function Playground({ query }: { query: URLSearchParams }) {
  const { colorScheme, changeTheme, state, changeState, width, changeWidth } = usePlayground(query);
  const preview = query.has("preview");
  const url = `?preview&state=${state}`;

  if (preview) {
    return (
      <main className={styles.example}>
        <ReferenceForm state={state} />
      </main>
    );
  }

  return (
    <>
      <header className={styles.bar}>
        <div className={styles.toolbar}>
          <Group gap="sm" wrap="nowrap">
            <IconLayersSubtract className={styles.symbol} size={36} stroke={1.75} aria-hidden="true" />
            <div>
              <Text size="xs" c="dimmed" fw={600}>
                Work Briefing
              </Text>
              <Title order={1}>Playground</Title>
            </div>
          </Group>
          <div className={styles.controls}>
            <NativeSelect label="Appearance" data={schemes} value={colorScheme} onChange={changeTheme} />
            <NativeSelect label="Viewport" data={widths} value={width} onChange={changeWidth} />
            <NativeSelect label="State" data={states} value={state} onChange={changeState} />
          </div>
        </div>
      </header>
      <main className={styles.main}>
        <div className={styles.description}>
          <div>
            <Title order={2}>Reference form</Title>
            <Text size="sm" c="dimmed">
              Local sample. Switching state or entering or leaving a fixed frame resets edits.
            </Text>
          </div>
          <Anchor className={styles.open} href={url} target="_blank" rel="noreferrer" size="sm">
            Open separately <IconArrowUpRight size={18} aria-hidden="true" />
          </Anchor>
        </div>
        {width ? (
          <section className={styles.frame} aria-label="Scrollable viewport">
            <iframe title={`Reference form at ${width} pixels`} src={url} width={width} />
          </section>
        ) : (
          <ReferenceForm key={state} state={state} />
        )}
      </main>
    </>
  );
}
