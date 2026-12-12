import { Anchor, Group, NativeSelect, Text, Title } from "@mantine/core";
import { IconArrowUpRight, IconLayersSubtract } from "@tabler/icons-react";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { schemes, states, widths } from "./constants/controls";
import { examples } from "./constants/examples";
import { usePlayground } from "./hooks/usePlayground";
import styles from "./Playground.module.css";

export function Playground({ query }: { query: URLSearchParams }) {
  const { colorScheme, changeTheme, state, changeState, width, changeWidth, example, changeExample, url } =
    usePlayground(query);
  const Example = example.view;
  if (query.has("preview")) {
    return (
      <main className={styles.example} aria-label={example.title}>
        <Example state={state} />
      </main>
    );
  }

  return (
    <>
      <header className={styles.bar}>
        <div className={styles.toolbar}>
          <Group gap="sm" wrap="nowrap">
            <IconLayersSubtract className="tw:text-accent" size={36} stroke={1.75} aria-hidden="true" />
            <div>
              <Text size="xs" c="dimmed" fw={600}>
                Work Briefing
              </Text>
              <Title order={1}>Playground</Title>
            </div>
          </Group>
          <div className={styles.controls}>
            <NativeSelect
              label="Example"
              data={examples.map(({ label, value }) => ({ label, value }))}
              value={example.value}
              onChange={changeExample}
            />
            <NativeSelect label="Appearance" data={schemes} value={colorScheme} onChange={changeTheme} />
            <NativeSelect label="Viewport" data={widths} value={width} onChange={changeWidth} />
            <NativeSelect label="State" data={states} value={state} onChange={changeState} />
          </div>
        </div>
      </header>
      <main className={styles.main}>
        <PageHeader
          title={example.title}
          description="Local data only. Changing examples, states or frame mode resets edits."
          actions={
            <Anchor className={styles.open} href={url} target="_blank" rel="noreferrer" size="sm">
              Open separately <IconArrowUpRight size={18} aria-hidden="true" />
            </Anchor>
          }
        />
        {width ? (
          <section className={styles.frame} aria-label="Scrollable viewport">
            <iframe title={`${example.title} at ${width} pixels`} src={url} width={width} />
          </section>
        ) : (
          <Example key={state} state={state} />
        )}
      </main>
    </>
  );
}
