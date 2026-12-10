import { Button, Group, Modal, Select, SimpleGrid, Stack, TextInput } from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { useDisclosure } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconCalendarEvent, IconFlag, IconPlus } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PRIORITY_LEVELS, type Priority } from "../../../shared/types";
import { api } from "../api";
import { newOpId, PRIORITY_META } from "../format";

export function NewTask({ onBrief = false }: { onBrief?: boolean }) {
  const qc = useQueryClient();
  const [opened, { open, close }] = useDisclosure();
  const [title, setTitle] = useState("");
  const [planned, setPlanned] = useState<string | null>(null);
  const [priority, setPriority] = useState<Priority>("");
  const [opId, setOpId] = useState(newOpId);
  const add = useMutation({
    mutationFn: () =>
      api.addTask({
        title: title.trim(),
        planned_date: planned,
        ...(priority ? { priority } : {}),
        op_id: opId,
      }),
    onSuccess: ({ task }) => {
      notifications.show({ color: "teal", title: "Task added", message: task.title });
      setTitle("");
      setPlanned(null);
      setPriority("");
      setOpId(newOpId());
      close();
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (err: Error) =>
      notifications.show({ color: "red", title: "Task could not be added", message: err.message }),
  });

  return (
    <>
      <Button
        className={onBrief ? "wb-hero-add" : undefined}
        leftSection={<IconPlus size={18} stroke={2} />}
        onClick={open}
      >
        New task
      </Button>
      <Modal
        opened={opened}
        onClose={close}
        title="New task"
        centered
        padding="lg"
        closeOnClickOutside={!add.isPending}
        closeOnEscape={!add.isPending}
        closeButtonProps={{ disabled: add.isPending, "aria-label": "Close new task" }}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim() && !add.isPending) add.mutate();
          }}
        >
          <Stack gap="lg">
            <TextInput
              data-autofocus
              label="Title"
              placeholder="What needs to get done?"
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.currentTarget.value)}
            />
            <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
              <Select
                label="Priority"
                placeholder="Auto"
                leftSection={<IconFlag size={17} stroke={1.7} />}
                clearable
                value={priority || null}
                onChange={(v) => setPriority((v as Priority) ?? "")}
                data={PRIORITY_LEVELS.map((value) => ({ value, label: PRIORITY_META[value]?.label ?? value }))}
              />
              <DatePickerInput
                label="Planned for"
                placeholder="Choose a date"
                leftSection={<IconCalendarEvent size={17} stroke={1.7} />}
                clearable
                value={planned}
                onChange={setPlanned}
                valueFormat="ddd D MMM"
              />
            </SimpleGrid>
            <Group justify="flex-end" gap="xs">
              <Button variant="default" disabled={add.isPending} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" loading={add.isPending} disabled={!title.trim()}>
                Add task
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </>
  );
}
