import { Button, Group, NumberInput, Select, Stack, TextInput } from "@mantine/core";
import { IconChevronDown, IconHash, IconPencil, IconPlus, IconTag } from "@tabler/icons-react";
import { FormSection } from "../../design-system/composites/layout/FormSection";
import { useAddRow } from "./hooks/useAddRow";
import type { Dataset, Draft } from "./types/Dataset";

export function AddRow({
  dataset,
  onAdd,
  onClose,
}: {
  dataset: Dataset;
  onAdd: (row: Draft) => void;
  onClose: () => void;
}) {
  const { form, submit } = useAddRow(onAdd);
  return (
    <form noValidate onSubmit={submit}>
      <Stack>
        <FormSection legend="Details" hint="This change only affects the current example.">
          <TextInput
            required
            data-autofocus
            label="Name"
            leftSectionPointerEvents="none"
            leftSection={<IconPencil size={18} aria-hidden="true" />}
            {...form.getInputProps("title")}
          />
          <Select
            rightSection={<IconChevronDown size={18} aria-hidden="true" />}
            rightSectionPointerEvents="none"
            required
            label={dataset.categoryLabel}
            leftSectionPointerEvents="none"
            leftSection={<IconTag size={18} aria-hidden="true" />}
            comboboxProps={{ withinPortal: false }}
            placeholder="Choose one"
            data={[...new Set(dataset.rows.map((row) => row.category))]}
            {...form.getInputProps("category")}
          />
          <NumberInput
            required
            label={dataset.quantityLabel}
            leftSectionPointerEvents="none"
            leftSection={<IconHash size={18} aria-hidden="true" />}
            inputMode="numeric"
            hideControls
            allowDecimal={false}
            allowNegative={false}
            {...form.getInputProps("quantity")}
          />
        </FormSection>
        <Group justify="flex-end">
          <Button variant="subtle" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" leftSection={<IconPlus size={18} aria-hidden="true" />}>
            Add {dataset.singular}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
