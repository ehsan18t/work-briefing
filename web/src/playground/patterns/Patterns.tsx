import { Group, NativeSelect } from "@mantine/core";
import { IconChevronDown, IconDatabase } from "@tabler/icons-react";
import type { PreviewState } from "../types/PreviewState";
import { datasets } from "./constants/datasets";
import { useDataset } from "./hooks/usePatterns";
import { SampleCollection } from "./SampleCollection";

export function Patterns({ state }: { state: PreviewState }) {
  const { dataset, change } = useDataset();
  return (
    <Group align="flex-end" justify="space-between" gap="sm">
      <NativeSelect
        label="Sample dataset"
        rightSection={<IconChevronDown size={18} aria-hidden="true" />}
        leftSectionPointerEvents="none"
        leftSection={<IconDatabase size={18} aria-hidden="true" />}
        className="tw:w-full"
        maw={{ base: "100%", xs: "20rem" }}
        description="Switching resets local changes."
        data={datasets.map(({ label }) => label)}
        value={dataset.label}
        onChange={change}
      />
      <SampleCollection key={dataset.label} dataset={dataset} state={state} />
    </Group>
  );
}
