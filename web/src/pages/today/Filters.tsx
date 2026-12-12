import { Button, Group, Select, UnstyledButton } from "@mantine/core";
import { IconAdjustmentsHorizontal, IconX } from "@tabler/icons-react";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { priorities } from "./constants/labels";
import type { BriefFilters } from "./types/brief";

export function Filters({ filters: f }: { filters: BriefFilters }) {
  return (
    <>
      <Button
        variant={f.expanded || f.active.length ? "light" : "subtle"}
        ref={f.trigger}
        px="xs"
        leftSection={<IconAdjustmentsHorizontal size={18} stroke={1.8} aria-hidden />}
        aria-expanded={f.expanded}
        aria-controls={f.expanded ? "queue-filters" : undefined}
        onClick={f.toggle}
      >
        Filters{f.active.length ? ` (${f.active.length})` : ""}
      </Button>
      {f.expanded ? (
        <div
          id="queue-filters"
          className="tw:col-span-full tw:py-3 tw:grid tw:gap-3 tw:@sm:grid-cols-2 tw:@3xl:grid-cols-4 tw:*:min-w-0"
        >
          {f.canFilterScope && (
            <Select
              label="Scope"
              value={f.scope}
              onChange={f.changeScope}
              allowDeselect={false}
              data={[
                { value: "all", label: "All tasks" },
                { value: "personal", label: "Personal only" },
              ]}
            />
          )}
          {f.canFilterProject && (
            <SearchSelect
              label="Project"
              placeholder="Search projects"
              value={f.project}
              onChange={f.setProject}
              data={f.projects}
              clearable
              clearButtonProps={{ "aria-label": "Clear project" }}
              nothingFoundMessage="No matching projects"
            />
          )}
          <Select label="Priority" value={f.priority} onChange={f.changePriority} data={priorities} />
          {f.canGroup && (
            <Select
              label="Group by"
              value={f.group}
              onChange={f.changeGroup}
              allowDeselect={false}
              data={[
                { value: "urgency", label: "Urgency" },
                { value: "project", label: "Project" },
              ]}
            />
          )}
          {f.active.length > 0 && (
            <Button variant="subtle" onClick={f.clearAll} className="tw:self-end tw:justify-self-start">
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        f.active.length > 0 && (
          <Group className="tw:col-span-full tw:py-2" gap="xs" aria-label="Applied filters">
            {f.active.map(({ field, value, clear }) => (
              <UnstyledButton
                key={field}
                onClick={clear}
                aria-label={`Remove ${field}: ${value}`}
                className="tw:flex tw:items-center tw:gap-2 tw:text-body tw:bg-tint tw:min-h-target tw:px-3 tw:rounded-control"
              >
                <span>
                  {field} <strong>{value}</strong>
                </span>
                <IconX size={18} aria-hidden className="tw:shrink-0" stroke={1.8} />
              </UnstyledButton>
            ))}
          </Group>
        )
      )}
    </>
  );
}
