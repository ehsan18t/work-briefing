import { day, localDayKey, ORIGIN_LABEL, PRIORITY_META, REPEAT_LABEL } from "../../format";
import type { TaskRowProps } from "./types/taskRow";

const KIND: Record<string, string> = { review: "Review", rsvp: "RSVP", qa: "QA", reply: "Reply" };

export function taskSummary(
  { task, showReason = true, showScope = true, showProject = true }: TaskRowProps,
  today: string,
  timezone?: string,
) {
  const due = localDayKey(task.due_date, timezone);
  const planned = task.planned_date;
  const overdue = Boolean(task.overdue);
  const origin = task.source_id?.startsWith("jira:")
    ? "Jira"
    : task.source_id?.startsWith("github:") || task.source_id?.startsWith("review:")
      ? "GitHub"
      : ORIGIN_LABEL[task.origin] || (task.created_by === "web" || task.created_by === "website" ? "Manual" : "");
  const kind = task.kind === "review" && task.re_review ? "Follow-up review" : KIND[task.kind];
  const priority =
    task.priority && task.priority !== "medium"
      ? PRIORITY_META[task.priority]?.label
      : !task.priority && task.source_priority === "Highest"
        ? "Jira Highest"
        : "";
  const deadline = due && (due === today ? "Due today" : `Due ${day(due)}`);
  const plan = planned && (planned === today ? "Planned for today" : `Planned for ${day(planned)}`);
  const reason = showReason && task.reason !== "on your list" ? task.reason : "";
  const primary = reason || deadline || priority || plan || task.flags[0] || kind || task.requester || "";
  const cue =
    overdue && !/^overdue/i.test(primary) ? `Overdue · ${primary}` : primary.charAt(0).toUpperCase() + primary.slice(1);
  const context = [
    showScope && task.scope === "personal" && "Personal",
    deadline && !/^(due |overdue)/i.test(cue) && deadline,
    plan && !/^planned for /i.test(cue) && plan,
    showProject && task.project !== "General" && task.project !== "Personal" && task.project,
    task.checklist.total > 0 &&
      `${task.checklist.done}/${task.checklist.total} ${task.checklist.total === 1 ? "item" : "items"}`,
    task.repeat_rule && REPEAT_LABEL[task.repeat_rule],
  ]
    .filter(Boolean)
    .join(" · ");
  const details = [task.id, origin, kind, task.requester, priority, ...task.flags].filter(Boolean).join(" · ");
  return { cue, context: context || (!cue && (origin || task.id)), details, overdue };
}
