import { Button, Group, NumberInput, Select, Stack, TextInput } from "@mantine/core";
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
          <TextInput required data-autofocus label="Name" {...form.getInputProps("title")} />
          <Select
            required
            label={dataset.categoryLabel}
            placeholder="Choose one"
            data={[...new Set(dataset.rows.map((row) => row.category))]}
            {...form.getInputProps("category")}
          />
          <NumberInput
            required
            label={dataset.quantityLabel}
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
          <Button type="submit">Add {dataset.singular}</Button>
        </Group>
      </Stack>
    </form>
  );
}
