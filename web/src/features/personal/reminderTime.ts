import dayjs from "dayjs";

export function formatReminderAt(iso: string, tz: string): string {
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

export function defaultLocalDateTime(tz: string): { date: string; time: string } {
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
