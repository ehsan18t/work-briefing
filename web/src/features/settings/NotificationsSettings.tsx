import { Divider, Select, Switch, TagsInput, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { useNotificationFields } from "./hooks/useNotificationFields";
import { MoneyPreferences } from "./MoneyPreferences";
import { Section } from "./Section";
import type { FormProps } from "./types/form";

export function NotificationsSettings({ form }: FormProps) {
  const { changeMinutes, changeDay, changeTarget, changeCurrency } = useNotificationFields({ form });
  const v = form.values;
  return (
    <>
      <Section
        title="Meeting reminders"
        description="Checked every minute. Meeting alerts always fire, even during quiet hours or outside work hours."
      >
        <Switch
          label="Enable all Telegram notifications"
          {...form.getInputProps("notifications.enabled", { type: "checkbox" })}
        />
        <Switch
          label="Send meeting reminders"
          {...form.getInputProps("notifications.meeting_reminders", { type: "checkbox" })}
        />
        <TagsInput
          label="Minutes before meeting"
          description="Type a number (1 to 180) and press Enter, e.g. 10, 5, 1"
          placeholder="Add minutes"
          value={(v.notifications?.meeting_minutes_before ?? [10, 1]).map(String)}
          onChange={changeMinutes}
        />
        <Switch
          label="Include open tasks, promises, and recent decisions on the first alert"
          {...form.getInputProps("notifications.meeting_context_on_first", { type: "checkbox" })}
        />
        <Switch
          label="Notify when a meeting is rescheduled, cancelled, or newly added today"
          description="Calendar syncs live every 5 minutes and verifies again right before each alert."
          {...form.getInputProps("notifications.calendar_change_alerts", { type: "checkbox" })}
        />
      </Section>
      <Section
        title="Daily digests & check-ins"
        description="All times use your profile timezone. Automatic digests respect quiet hours."
      >
        <FieldGroup>
          <Switch
            label="Morning briefing digest"
            {...form.getInputProps("notifications.morning_digest", { type: "checkbox" })}
          />
          <TextInput label="Time" type="time" {...form.getInputProps("notifications.morning_time")} />
          <Switch
            label="Weekdays only"
            {...form.getInputProps("notifications.morning_weekdays_only", { type: "checkbox" })}
          />
        </FieldGroup>
        <Divider />
        <FieldGroup>
          <Switch
            label="Midday urgent & overdue nudge"
            {...form.getInputProps("notifications.midday_nudge", { type: "checkbox" })}
          />
          <TextInput label="Time" type="time" {...form.getInputProps("notifications.midday_time")} />
          <Switch
            label="Weekdays only"
            {...form.getInputProps("notifications.midday_weekdays_only", { type: "checkbox" })}
          />
        </FieldGroup>
        <Divider />
        <FieldGroup>
          <Switch
            label="End-of-day check-in"
            {...form.getInputProps("notifications.evening_checkin", { type: "checkbox" })}
          />
          <TextInput label="Time" type="time" {...form.getInputProps("notifications.evening_time")} />
          <Switch
            label="Weekdays only"
            {...form.getInputProps("notifications.evening_weekdays_only", { type: "checkbox" })}
          />
        </FieldGroup>
      </Section>
      <Section
        title="Quiet hours"
        description="Pauses automatic digests overnight. Meeting reminders and explicit custom reminders still fire."
      >
        <FieldGroup>
          <TextInput label="Quiet start" type="time" {...form.getInputProps("notifications.quiet_start")} />
          <TextInput label="Quiet end" type="time" {...form.getInputProps("notifications.quiet_end")} />
        </FieldGroup>
      </Section>
      <Section
        title="Telegram AI & Money alerts"
        description="Plain messages use Gemini 3.5 Flash Lite (500/day). Use /smart for Gemini 3.8 Flash."
      >
        <Switch
          label="Auto-parse plain Telegram messages, voice notes, and receipt photos (Flash Lite)"
          {...form.getInputProps("notifications.telegram_auto_ai", { type: "checkbox" })}
        />
        <Switch
          label="Bill soft & hard deadline reminders (with one-tap Paid / Snooze)"
          {...form.getInputProps("notifications.money_bill_alerts", { type: "checkbox" })}
        />
        <Switch
          label="Spending pace & savings-risk warnings"
          {...form.getInputProps("notifications.money_pace_alerts", { type: "checkbox" })}
        />
        <Switch
          label="Category budget 80% / 100% alerts with top drivers"
          {...form.getInputProps("notifications.money_budget_alerts", { type: "checkbox" })}
        />
        <FieldGroup>
          <Switch
            label="Weekly money reflection & month-end rollover summary"
            {...form.getInputProps("notifications.money_weekly_digest", { type: "checkbox" })}
          />
          <Select
            label="Weekly reflection day"
            allowDeselect={false}
            data={[
              { value: "0", label: "Sunday" },
              { value: "1", label: "Monday" },
              { value: "2", label: "Tuesday" },
              { value: "3", label: "Wednesday" },
              { value: "4", label: "Thursday" },
              { value: "5", label: "Friday" },
              { value: "6", label: "Saturday" },
            ]}
            value={String(v.notifications?.money_weekly_day ?? 5)}
            onChange={changeDay}
          />
        </FieldGroup>
        <Switch
          label="One-line Safe-to-Spend pulse after logging expenses"
          {...form.getInputProps("notifications.money_post_log_pulse", { type: "checkbox" })}
        />
      </Section>
      <MoneyPreferences form={form} changeTarget={changeTarget} changeCurrency={changeCurrency} />
    </>
  );
}
