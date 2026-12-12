import type { FormProps } from "../types/form";

export function useNotificationFields({ form }: FormProps) {
  function changeMinutes(vals: string[]) {
    const nums = vals.map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 180);
    form.setFieldValue(
      "notifications.meeting_minutes_before",
      [...new Set(nums)].sort((a, b) => b - a),
    );
  }
  function changeDay(val: string | null) {
    if (val !== null) form.setFieldValue("notifications.money_weekly_day", Number(val));
  }
  function changeTarget(val: string | number) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0) form.setFieldValue("money.default_monthly_savings_minor", Math.round(n * 100));
  }
  return {
    changeMinutes,
    changeDay,
    changeTarget,
    changeCurrency: (value: string) => form.setFieldValue("money.currency", value.toUpperCase()),
  };
}
