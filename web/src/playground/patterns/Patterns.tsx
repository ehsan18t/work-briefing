import { NativeSelect, Stack } from "@mantine/core";
import type { PreviewState } from "../types/PreviewState";
import { datasets } from "./constants/datasets";
import { useDataset } from "./hooks/usePatterns";
import { SampleCollection } from "./SampleCollection";

export function Patterns({ state }: { state: PreviewState }) {
  const { dataset, change } = useDataset();
  return (
    <Stack>
      <NativeSelect
        label="Sample dataset"
        description="Switching resets local changes."
        data={datasets.map(({ label }) => label)}
        value={dataset.label}
        onChange={change}
      />
      <SampleCollection key={dataset.label} dataset={dataset} state={state} />
    </Stack>
  );
}
