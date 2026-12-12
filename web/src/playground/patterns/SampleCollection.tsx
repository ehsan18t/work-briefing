import { Alert, Button, Group, Skeleton, Text } from "@mantine/core";
import { IconAlertCircle, IconInbox, IconPlus, IconRestore } from "@tabler/icons-react";
import { Collection } from "../../design-system/composites/collection/Collection";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { DetailPanel } from "../../design-system/composites/dialogs/DetailPanel";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import type { PreviewState } from "../types/PreviewState";
import { AddRow } from "./AddRow";
import { usePatterns } from "./hooks/usePatterns";
import type { Dataset } from "./types/Dataset";

export function SampleCollection({ dataset, state }: { dataset: Dataset; state: PreviewState }) {
  const sample = usePatterns(dataset, state);
  const { label, categoryLabel, quantityLabel, singular } = dataset;
  if (state === "loading")
    return (
      <div className="tw:w-full" role="status">
        Loading {label.toLowerCase()}…<Skeleton height="var(--wb-target)" mt="sm" />
      </div>
    );
  if (sample.unavailable)
    return (
      <Alert
        className="tw:w-full"
        icon={state === "empty" ? <IconInbox aria-hidden="true" /> : <IconAlertCircle aria-hidden="true" />}
        color={state === "empty" ? "accent" : "danger"}
        title={state === "empty" ? `No ${label.toLowerCase()} yet` : "Sample unavailable"}
      >
        <Button variant="outline" onClick={sample.recover}>
          {state === "empty" ? "Load examples" : "Retry"}
        </Button>
      </Alert>
    );
  return (
    <>
      {!sample.readOnly && (
        <Group gap="xs">
          <Button
            variant="subtle"
            leftSection={<IconRestore size={18} aria-hidden="true" />}
            disabled={sample.disabled}
            onClick={sample.reset.open}
          >
            Reset
          </Button>
          <Button
            leftSection={<IconPlus size={18} aria-hidden="true" />}
            ref={sample.focusRestored}
            disabled={sample.disabled}
            onClick={sample.editor.open}
          >
            Add {singular}
          </Button>
        </Group>
      )}
      <div className="tw:w-full tw:min-w-0">
        <Text role="status" size="sm" mb={sample.feedback ? "sm" : 0} className="tw:text-success">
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
      </div>
      <DetailPanel opened={sample.inspecting} onClose={sample.details.close} title={sample.selected?.title ?? label}>
        <dl className="tw:m-0 tw:grid tw:grid-cols-[auto_minmax(0,1fr)] tw:items-baseline tw:gap-4">
          <dt className="tw:text-body tw:text-muted">{categoryLabel}</dt>
          <dd className="tw:m-0 tw:font-semibold">{sample.selected?.category}</dd>
          <dt className="tw:text-body tw:text-muted">{quantityLabel}</dt>
          <dd className="tw:m-0 tw:font-semibold">{sample.selected?.quantity}</dd>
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
    </>
  );
}
