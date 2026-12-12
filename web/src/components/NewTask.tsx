import {
  Button,
  Group,
  Modal,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { useDisclosure } from "@mantine/hooks";
import { IconCalendarEvent, IconFlag, IconPlus, IconRepeat } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PRIORITY_LEVELS, type Priority, REPEAT_RULES, type RepeatRule, type TaskScope } from "../../../shared/types";
import { api } from "../api";
import { newOpId, PRIORITY_META, REPEAT_LABEL } from "../format";
import { useScopeMode, useTaskNotice } from "../presentation";

export function NewTask() {
  const workOnly = useScopeMode() === "work";
  const notify = useTaskNotice();
  const qc = useQueryClient();
  const [opened, { open, close }] = useDisclosure();
  const [title, setTitle] = useState("");
  const [scope, setScope] = useState<TaskScope>("work");
  const [planned, setPlanned] = useState<string | null>(null);
  const [priority, setPriority] = useState<Priority>("");
  const [repeat, setRepeat] = useState<RepeatRule>("");
  const [notes, setNotes] = useState("");
  const [opId, setOpId] = useState(newOpId);
  const add = useMutation({
    mutationFn: () =>
      api.addTask({
        title: title.trim(),
        scope: workOnly ? "work" : scope,
        planned_date: planned,
        ...(priority ? { priority } : {}),
        ...(repeat ? { repeat_rule: repeat } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        op_id: opId,
      }),
    onSuccess: ({ task }) => {
      notify({ color: "teal", title: "Task added", message: task.title }, "Work task added.");
      setTitle("");
      setPlanned(null);
      setPriority("");
      setRepeat("");
      setNotes("");
      setOpId(newOpId());
      close();
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["context"] });
    },
    onError: (err: Error) =>
      notify({ color: "red", title: "Task could not be added", message: err.message }, "Task could not be added."),
  });

  return (
    <>
      <Button className="wb-global-add" aria-label="New task" onClick={open}>
        <IconPlus size={17} stroke={2} />
        <span>New task</span>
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
          <Stack gap="md">
            {!workOnly && (
              <Stack gap={4}>
                <Text size="sm" fw={500}>
                  Scope
                </Text>
                <SegmentedControl
                  fullWidth
                  size="xs"
                  value={scope}
                  onChange={(v) => setScope(v as TaskScope)}
                  data={[
                    { value: "work", label: "Work" },
                    { value: "personal", label: "Personal" },
                  ]}
                />
              </Stack>
            )}
            <TextInput
              data-autofocus
              label="Title"
              placeholder={scope === "personal" ? "e.g. Buy medicines, Call doctor..." : "What needs to get done?"}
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
            <Select
              label="Repeat"
              placeholder="Does not repeat"
              leftSection={<IconRepeat size={16} stroke={1.7} />}
              clearable
              value={repeat || null}
              onChange={(v) => setRepeat((v as RepeatRule) ?? "")}
              data={REPEAT_RULES.map((value) => ({ value, label: REPEAT_LABEL[value] ?? value }))}
            />
            <Textarea
              label="Notes or checklist"
              placeholder={"Optional details, or checklist items:\n- [ ] Item 1\n- [ ] Item 2"}
              autosize
              minRows={2}
              maxRows={6}
              maxLength={4000}
              value={notes}
              onChange={(e) => setNotes(e.currentTarget.value)}
            />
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
