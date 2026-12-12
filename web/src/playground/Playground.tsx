import { Anchor, Group, NativeSelect, Text, Title } from "@mantine/core";
import { IconArrowUpRight, IconChevronDown, IconLayersSubtract } from "@tabler/icons-react";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { schemes, states, widths } from "./constants/controls";
import { examples } from "./constants/examples";
import { usePlayground } from "./hooks/usePlayground";
import styles from "./Playground.module.css";

const page = "tw:mx-auto tw:max-w-page tw:px-gutter";

const menu = {
  rightSection: <IconChevronDown size={18} aria-hidden="true" />,
  rightSectionWidth: "var(--mantine-spacing-xl)",
};

export function Playground({ query }: { query: URLSearchParams }) {
  const { colorScheme, changeTheme, state, changeState, width, changeWidth, example, changeExample, url } =
    usePlayground(query);
  const Example = example.view;
  if (query.has("preview")) {
    return (
      <main className={`${page} tw:pt-safe-top tw:pb-bottom`} aria-label={example.title}>
        <Example state={state} />
      </main>
    );
  }

  return (
    <>
      <header className={`${styles.bar} tw:bg-surface`}>
        <div className={`${page} tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-4 tw:py-4`}>
          <Group gap="sm" wrap="nowrap">
            <IconLayersSubtract className="tw:text-accent" size={32} stroke={1.75} aria-hidden="true" />
            <div>
              <Text size="xs" className="tw:text-accent tw:font-bold tw:uppercase tw:tracking-wider">
                Work Briefing
              </Text>
              <Title order={1} className="tw:tracking-tight">
                Playground
              </Title>
            </div>
          </Group>
          <div className={`${styles.controls} tw:grid tw:grid-cols-4 tw:gap-3 tw:min-w-0 tw:*:min-w-0`}>
            <NativeSelect
              {...menu}
              label="Example"
              data={examples.map(({ label, value }) => ({ label, value }))}
              value={example.value}
              onChange={changeExample}
            />
            <NativeSelect {...menu} label="Appearance" data={schemes} value={colorScheme} onChange={changeTheme} />
            <NativeSelect {...menu} label="Viewport" data={widths} value={width} onChange={changeWidth} />
            <NativeSelect {...menu} label="State" data={states} value={state} onChange={changeState} />
          </div>
        </div>
      </header>
      <main className={`${width ? "tw:px-gutter" : page} tw:pt-6 tw:pb-bottom`}>
        <PageHeader
          order={2}
          title={example.title}
          description={
            example.value === "patterns"
              ? "Select a name to inspect its details."
              : "Local only. Changing the preview resets edits."
          }
          action={
            <Anchor
              className="tw:inline-flex tw:min-h-target tw:items-center tw:gap-2 tw:whitespace-nowrap tw:font-semibold"
              href={url}
              target="_blank"
              rel="noreferrer"
              size="sm"
            >
              Open separately <IconArrowUpRight size={18} aria-hidden="true" />
            </Anchor>
          }
        />
        {width ? (
          <section
            className={`${styles.frame} tw:max-w-full tw:overflow-auto tw:bg-rule tw:py-3 tw:rounded-xl`}
            aria-label="Scrollable viewport"
          >
            <iframe
              className="tw:mx-auto tw:block tw:rounded-xl tw:border-none"
              title={`${example.title} at ${width} pixels`}
              src={url}
              width={width}
            />
          </section>
        ) : (
          <Example key={state} state={state} />
        )}
      </main>
    </>
  );
}
