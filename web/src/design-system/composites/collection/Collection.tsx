import {
  Anchor,
  Button,
  Checkbox,
  Drawer,
  Group,
  NativeSelect,
  Stack,
  Table,
  Text,
  TextInput,
  VisuallyHidden,
} from "@mantine/core";
import {
  IconAdjustmentsHorizontal,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconSearch,
  IconSearchOff,
  IconSortAscending,
  IconTag,
} from "@tabler/icons-react";
import drawerStyles from "../dialogs/Dialog.module.css";
import styles from "./Collection.module.css";
import { useCollection } from "./hooks/useCollection";
import { useSelection } from "./hooks/useSelection";
import type { CollectionProps } from "./types/Collection";

const filtersIcon = <IconChevronDown size={18} aria-hidden="true" />;

export function Collection(props: CollectionProps) {
  const { rows, label, categoryLabel, quantityLabel } = props;
  const list = useCollection(props);
  const selection = useSelection(rows, list.visible);
  const sorts = [
    { value: "title", label: "Name A–Z" },
    { value: "low", label: `${quantityLabel}: low first` },
    { value: "high", label: `${quantityLabel}: high first` },
  ];
  const filters = (
    <>
      <NativeSelect
        rightSection={filtersIcon}
        leftSectionPointerEvents="none"
        label={categoryLabel}
        leftSection={<IconTag size={18} aria-hidden="true" />}
        data={[{ value: "", label: "All" }, ...list.choices]}
        value={list.active}
        onChange={list.filter}
      />
      <NativeSelect
        rightSection={filtersIcon}
        leftSectionPointerEvents="none"
        label="Sort by"
        leftSection={<IconSortAscending size={18} aria-hidden="true" />}
        data={sorts}
        value={list.sort}
        onChange={list.order}
      />
    </>
  );
  return (
    <section className={styles.collection} aria-label={label}>
      <div className={styles.toolbar}>
        <TextInput
          label="Search by name"
          type="search"
          leftSectionPointerEvents="none"
          leftSection={<IconSearch size={18} aria-hidden="true" />}
          placeholder="Find a name"
          ref={list.input}
          value={list.query}
          onChange={list.search}
        />
        <div className={styles.filters}>{filters}</div>
        <Button
          variant="default"
          className={styles.trigger}
          leftSection={<IconAdjustmentsHorizontal size={18} aria-hidden="true" />}
          onClick={list.sheet.open}
        >
          Filter and sort
        </Button>
      </div>
      <Drawer
        opened={list.opened}
        onClose={list.sheet.close}
        returnFocus={false}
        onExitTransitionEnd={list.focusSearch}
        title="Filter and sort"
        position="bottom"
        classNames={drawerStyles}
        styles={{ content: { height: "auto" } }}
        closeButtonProps={{ "aria-label": "Close filters" }}
      >
        <Stack>
          {filters}
          <Button onClick={list.sheet.close}>Show results ({list.count})</Button>
        </Stack>
      </Drawer>
      <Group justify="space-between" gap="xs" my="sm" className={styles.summary}>
        <Text role="status" size="sm" c="dimmed">
          {list.count} of {rows.length} · {selection.count} selected
          {list.active && ` · ${categoryLabel}: ${list.active}`}
          <span className={styles.order}> · {sorts.find((item) => item.value === list.sort)?.label}</span>
        </Text>
        {(list.query || list.active) && (
          <Button variant="subtle" onClick={list.clear}>
            Clear filters
          </Button>
        )}
      </Group>
      <Group justify="space-between" gap="xs" ps="sm">
        <Checkbox
          label="Select page"
          checked={selection.all}
          indeterminate={selection.mixed}
          onChange={selection.togglePage}
          disabled={!list.count}
        />
        <Button
          variant="subtle"
          aria-disabled={!selection.count}
          data-disabled={!selection.count}
          onClick={selection.count ? selection.clear : undefined}
        >
          Clear selection
        </Button>
      </Group>
      {list.visible.length ? (
        <Table withRowBorders={false} className={styles.table} layout="fixed" aria-label={label} tabularNums>
          <Table.Thead className={styles.head}>
            <Table.Tr>
              <Table.Th scope="col" className={styles.pick}>
                <VisuallyHidden>Select</VisuallyHidden>
              </Table.Th>
              <Table.Th scope="col" aria-sort={list.sort === "title" ? "ascending" : undefined}>
                Name
              </Table.Th>
              <Table.Th scope="col">{categoryLabel}</Table.Th>
              <Table.Th
                scope="col"
                className={styles.number}
                aria-sort={list.sort === "title" ? undefined : list.sort === "low" ? "ascending" : "descending"}
              >
                {quantityLabel}
              </Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody className={styles.body}>
            {list.visible.map((row) => (
              <Table.Tr key={row.id} className={styles.row} data-selected={selection.selected.has(row.id) || undefined}>
                <Table.Td className={styles.pick}>
                  <Checkbox
                    value={row.id}
                    checked={selection.selected.has(row.id)}
                    onChange={selection.toggle}
                    label={<VisuallyHidden>Select {row.title}</VisuallyHidden>}
                    classNames={{ body: styles.hit }}
                  />
                </Table.Td>
                <Table.Th scope="row">
                  <Anchor component="button" type="button" className={styles.name} value={row.id} onClick={list.show}>
                    <span>{row.title}</span>
                    <IconChevronRight size={16} className="tw:shrink-0 tw:text-muted" aria-hidden="true" />
                  </Anchor>
                </Table.Th>
                <Table.Td>
                  <span className={styles.context} aria-hidden="true">
                    {categoryLabel}:{" "}
                  </span>
                  <span className={styles.category}>{row.category}</span>
                </Table.Td>
                <Table.Td className={styles.number}>
                  <span className={styles.context} aria-hidden="true">
                    {quantityLabel}:{" "}
                  </span>
                  {row.quantity}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      ) : (
        <Group my="lg" gap="sm" wrap="nowrap" className="tw:text-muted">
          <IconSearchOff size={20} className="tw:shrink-0" aria-hidden="true" />
          <Text>No matches. Try another name or clear the filters.</Text>
        </Group>
      )}
      {list.pages > 1 && (
        <Group justify="space-between" gap="xs" mt="sm">
          <Button
            leftSection={<IconChevronLeft size={18} aria-hidden="true" />}
            variant="subtle"
            onClick={list.page > 1 ? list.previous : undefined}
            aria-disabled={list.page === 1}
            data-disabled={list.page === 1}
          >
            Previous
          </Button>
          <Text role="status" size="sm">
            {list.page} / {list.pages}
          </Text>
          <Button
            rightSection={<IconChevronRight size={18} aria-hidden="true" />}
            variant="subtle"
            onClick={list.page < list.pages ? list.next : undefined}
            aria-disabled={list.page === list.pages}
            data-disabled={list.page === list.pages}
          >
            Next
          </Button>
        </Group>
      )}
    </section>
  );
}
