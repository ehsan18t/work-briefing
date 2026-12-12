import type { Settings } from "../../../../../shared/types";
import { parseModels } from "../draft";
import type { FormProps } from "../types/form";

export function useModelSettings({ form }: FormProps, defaults: Settings) {
  const currentLlm = parseModels(form.values.models);
  const profiles = Object.keys(currentLlm?.profiles ?? form.values.llm.profiles);
  const missingDefaultProfiles = Object.keys(defaults.llm.profiles).filter(
    (key) => currentLlm && !Object.hasOwn(currentLlm.profiles, key),
  );
  const missingDefaultModels = Object.keys(defaults.llm.models).filter(
    (key) => currentLlm && !Object.hasOwn(currentLlm.models, key),
  );
  function addDefaultLlm() {
    if (currentLlm)
      form.setFieldValue(
        "models",
        JSON.stringify(
          {
            profiles: { ...defaults.llm.profiles, ...currentLlm.profiles },
            models: { ...defaults.llm.models, ...currentLlm.models },
          },
          null,
          2,
        ),
      );
  }
  return { profiles, missingDefaultModels, missingDefaultProfiles, addDefaultLlm };
}
