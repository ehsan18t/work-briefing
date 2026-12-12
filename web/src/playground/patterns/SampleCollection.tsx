import { Alert, Button, Paper, Skeleton, Text } from "@mantine/core";
import { Collection } from "../../design-system/composites/collection/Collection";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { DetailPanel } from "../../design-system/composites/dialogs/DetailPanel";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { PageHeader } from "../../design-system/composites/layout/PageHeader";
import type { PreviewState } from "../types/PreviewState";
import { AddRow } from "./AddRow";
import { usePatterns } from "./hooks/usePatterns";
import type { Dataset } from "./types/Dataset";

export function SampleCollection({ dataset, state }: { dataset: Dataset; state: PreviewState }) {
  const sample = usePatterns(dataset, state);
  const { label, categoryLabel, quantityLabel, singular } = dataset;
  if (state === "loading")
    return (
      <div role="status">
        Loading {label.toLowerCase()}…<Skeleton height="var(--wb-target)" mt="sm" />
      </div>
    );
  if (sample.unavailable)
    return (
      <Alert
        color={state === "empty" ? "lagoon" : "red"}
        title={state === "empty" ? `No ${label.toLowerCase()} yet` : "Sample unavailable"}
      >
        <Button variant="outline" onClick={sample.recover}>
          {state === "empty" ? "Load examples" : "Retry"}
        </Button>
      </Alert>
    );
  return (
    <Paper p="md" bg="var(--wb-surface)">
      <PageHeader
        title={label}
        description="Open a row for details. Changes stay in this example."
        actions={
          !sample.readOnly && (
            <>
              <Button variant="subtle" disabled={sample.disabled} onClick={sample.reset.open}>
                Reset
              </Button>
              <Button ref={sample.focusRestored} disabled={sample.disabled} onClick={sample.editor.open}>
                Add {singular}
              </Button>
            </>
          )
        }
      />
      <Text role="status" size="sm" c="dimmed">
        {sample.feedback}
      </Text>
      <Collection
        key={sample.revision}
        rows={sample.rows}
        label={label}
        categoryLabel={categoryLabel}
        quantityLabel={quantityLabel}
        onOpen={sample.inspect}
      />
      <DetailPanel opened={sample.inspecting} onClose={sample.details.close} title={sample.selected?.title ?? label}>
        <dl>
          <dt>{categoryLabel}</dt>
          <dd>{sample.selected?.category}</dd>
          <dt>{quantityLabel}</dt>
          <dd>{sample.selected?.quantity}</dd>
        </dl>
      </DetailPanel>
      <ResponsiveDialog opened={sample.editing} onClose={sample.editor.close} title={`Add ${singular}`}>
        <AddRow dataset={dataset} onAdd={sample.add} onClose={sample.editor.close} />
      </ResponsiveDialog>
      <ConfirmDialog
        opened={sample.resetting}
        onClose={sample.reset.close}
        onConfirm={sample.restore}
        title="Reset sample?"
        confirmLabel="Reset sample"
      >
        This clears filters and selections and removes any {label.toLowerCase()} you added to this example.
      </ConfirmDialog>
    </Paper>
  );
}
