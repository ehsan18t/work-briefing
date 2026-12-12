import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Menu,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBell, IconClock, IconPlus, IconRepeat, IconTrash } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import dayjs from "dayjs";
import { useState } from "react";
import { REPEAT_RULES, type ReminderView, type RepeatRule } from "../../../shared/types";
import { api } from "../api";
import { ResponsiveDialog } from "../design-system/composites/dialogs/ResponsiveDialog";
import { CompletionCheckbox } from "../design-system/primitives/CompletionCheckbox";
import { REPEAT_LABEL } from "../format";
import { EmptyState, SectionHeader } from "./ui";

function formatReminderAt(iso: string, tz: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return dayjs(iso).format("ddd D MMM, HH:mm");
  }
}

function defaultLocalDateTime(tz: string): { date: string; time: string } {
  const target = new Date(Date.now() + 3_600_000);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(target);
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const hh = String(Number(map.get("hour") ?? "9") % 24).padStart(2, "0");
    return { date: `${map.get("year")}-${map.get("month")}-${map.get("day")}`, time: `${hh}:00` };
  } catch {
    return { date: dayjs(target).format("YYYY-MM-DD"), time: dayjs(target).format("HH:00") };
  }
}

function AddReminderModal({ timezone, onClose }: { timezone: string; onClose: () => void }) {
  const qc = useQueryClient();
  const initial = defaultLocalDateTime(timezone);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [repeat, setRepeat] = useState<RepeatRule>("");
  const [notes, setNotes] = useState("");

  const add = useMutation({
    mutationFn: () =>
      api.addReminder({
        title: title.trim(),
        remind_at: `${date} ${time}`,
        ...(repeat ? { repeat_rule: repeat } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      notifications.show({ color: "success", message: "Reminder scheduled" });
      onClose();
    },
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not saved", message: err.message }),
  });

  return (
    <ResponsiveDialog opened onClose={onClose} title="New timed reminder" centered>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && !add.isPending) add.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput
            data-autofocus
            label="What should I remind you about?"
            placeholder="e.g. Buy Napa and Vitamin D"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            required
          />
          <SimpleGrid cols={2} spacing="sm">
            <TextInput
              label="Date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.currentTarget.value)}
              required
            />
            <TextInput
              label="Time"
              type="time"
              value={time}
              onChange={(e) => setTime(e.currentTarget.value)}
              required
            />
          </SimpleGrid>
          <Select
            label="Repeat"
            clearable
            placeholder="One-time"
            leftSection={<IconRepeat size={15} />}
            value={repeat || null}
            onChange={(v) => setRepeat((v as RepeatRule) ?? "")}
            data={REPEAT_RULES.map((r) => ({ value: r, label: REPEAT_LABEL[r] ?? r }))}
          />
          <TextInput
            label="Notes (optional)"
            placeholder="Pharmacy near home"
            value={notes}
            onChange={(e) => setNotes(e.currentTarget.value)}
          />
          <Group justify="flex-end" pt="xs">
            <Button variant="default" size="xs" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="xs" loading={add.isPending} disabled={!title.trim()}>
              Schedule reminder
            </Button>
          </Group>
        </Stack>
      </form>
    </ResponsiveDialog>
  );
}

export function RemindersSection({ reminders, timezone }: { reminders: ReminderView[]; timezone: string }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const done = () => qc.invalidateQueries({ queryKey: ["brief"] });

  const complete = useMutation({
    mutationFn: (id: string) => api.completeReminder(id),
    onSuccess: () => notifications.show({ message: "Reminder completed" }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Failed", message: err.message }),
    onSettled: done,
  });
  const snooze = useMutation({
    mutationFn: ({ id, minutes }: { id: string; minutes: number }) => api.snoozeReminder(id, { minutes }),
    onSuccess: () => notifications.show({ message: "Reminder snoozed" }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Failed", message: err.message }),
    onSettled: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteReminder(id),
    onSuccess: () => notifications.show({ message: "Reminder removed" }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Failed", message: err.message }),
    onSettled: done,
  });

  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center" wrap="wrap" gap="xs">
        <SectionHeader
          title="Timed reminders"
          count={reminders.length}
          subtitle="Sent via Telegram at the exact minute"
        />
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<IconPlus size={13} stroke={2} />}
          onClick={() => setAdding(true)}
        >
          Add reminder
        </Button>
      </Group>

      {reminders.length ? (
        <Stack gap={6}>
          {reminders.map((r) => (
            <Paper key={r.id} px="sm" py={10} radius="md" className="wb-card">
              <Group justify="space-between" wrap="nowrap" gap="sm">
                <Group wrap="nowrap" gap="sm" style={{ flex: 1, minWidth: 0 }}>
                  <CompletionCheckbox
                    aria-label={`Complete ${r.id}`}
                    checked={false}
                    disabled={complete.isPending}
                    onChange={() => complete.mutate(r.id)}
                  />
                  <Stack gap={2} style={{ minWidth: 0 }}>
                    <Group gap={6} wrap="wrap">
                      <Text size="sm" fw={500}>
                        {r.title}
                      </Text>
                      {r.sent_at && (
                        <Badge size="xs" variant="light" color="warning">
                          Sent
                        </Badge>
                      )}
                      {r.repeat_rule && (
                        <Badge size="xs" variant="light" color="neutral" leftSection={<IconRepeat size={10} />}>
                          {REPEAT_LABEL[r.repeat_rule] ?? r.repeat_rule}
                        </Badge>
                      )}
                    </Group>
                    <Group gap={6} wrap="wrap">
                      <IconBell size={12} style={{ color: "var(--wb-muted)" }} />
                      <Text size="xs" c="dimmed" className="wb-tabular">
                        {formatReminderAt(r.remind_at, timezone)}
                        {r.notes ? ` · ${r.notes}` : ""} · {r.id}
                      </Text>
                    </Group>
                  </Stack>
                </Group>
                <Group gap={2} wrap="nowrap">
                  <Menu position="bottom-end" withinPortal>
                    <Menu.Target>
                      <Tooltip label="Snooze">
                        <ActionIcon size="sm" variant="subtle" color="neutral" aria-label="Snooze reminder">
                          <IconClock size={15} stroke={1.8} />
                        </ActionIcon>
                      </Tooltip>
                    </Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Label>Snooze for</Menu.Label>
                      <Menu.Item onClick={() => snooze.mutate({ id: r.id, minutes: 15 })}>15 minutes</Menu.Item>
                      <Menu.Item onClick={() => snooze.mutate({ id: r.id, minutes: 60 })}>1 hour</Menu.Item>
                      <Menu.Item onClick={() => snooze.mutate({ id: r.id, minutes: 180 })}>3 hours</Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                  <Tooltip label="Delete">
                    <ActionIcon
                      size="sm"
                      variant="subtle"
                      color="danger"
                      aria-label="Delete reminder"
                      onClick={() => remove.mutate(r.id)}
                    >
                      <IconTrash size={15} stroke={1.8} />
                    </ActionIcon>
                  </Tooltip>
                </Group>
              </Group>
            </Paper>
          ))}
        </Stack>
      ) : (
        <EmptyState message="No timed reminders scheduled. Add one here, via MCP, or by messaging your Telegram bot." />
      )}
      {adding && <AddReminderModal timezone={timezone} onClose={() => setAdding(false)} />}
    </Stack>
  );
}
