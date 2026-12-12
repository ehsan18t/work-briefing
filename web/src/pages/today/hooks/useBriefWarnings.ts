import { useQuery } from "@tanstack/react-query";
import { api } from "../../../api";
import { soon } from "../../../format";

export function useBriefWarnings() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  if (!me.data) return null;
  const hints: { text: string; tab: string }[] = [];
  if (!me.data.settings_saved) hints.push({ text: "Review your name, timezone and sources.", tab: "profile" });
  if (me.data.google.status !== "connected")
    hints.push({
      text: "Connect Google so refreshes can read mail, calendar, chat and meeting notes.",
      tab: "connections",
    });
  if (!me.data.runner) hints.push({ text: "Connect your runner repository so Refresh works.", tab: "connections" });
  if (me.data.keys.db_token_expires && soon(me.data.keys.db_token_expires))
    hints.push({
      text: `Your runner's database token expires ${me.data.keys.db_token_expires}. Create a new one and update TURSO_AUTH_TOKEN.`,
      tab: "connections",
    });

  const run = me.data.last_run;
  const problems = Object.entries(run?.sources ?? {}).filter(([, s]) => !["ok", "off"].includes(s.state));
  return { hints, run, problems };
}
