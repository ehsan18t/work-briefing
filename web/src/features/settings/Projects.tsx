import { Button } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";
import { useProjects } from "./hooks/useProjects";
import { PickerButton } from "./PickerButton";
import { ProjectFields } from "./ProjectFields";
import { Section } from "./Section";
import type { SourceProps } from "./types/form";

export function Projects({ form, spaces, opts }: SourceProps) {
  const { addProject, removeProject } = useProjects({ form });
  return (
    <Section
      title="Projects"
      description="Match requests to projects using chat spaces, repositories, Jira sites, and keywords."
    >
      <PickerButton state={spaces} label="Load spaces & group chats" />

      {form.values.projects.map((proj, i) => (
        <ProjectFields
          key={proj.rowId}
          i={i}
          proj={proj}
          form={form}
          spaces={spaces}
          opts={opts}
          onRemove={() => removeProject(i)}
        />
      ))}
      <Button variant="light" leftSection={<IconPlus size={14} />} onClick={addProject} w="fit-content">
        Add project
      </Button>
    </Section>
  );
}
