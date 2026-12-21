import { AI_PROTOCOLS } from "../../../../../shared/ai.ts";
import type {
  HostedRunnerStatus,
  HostedRunView,
  HostedTranscriptCatalog,
} from "../../../../../shared/ai_hosted_run_api.ts";
import { DATA_CLASSES, type Preview, TRANSCRIPT_FIELDS } from "../../../../../shared/ai_preview.ts";

const label = (s: unknown) =>
  typeof s === "string" &&
  s.trim() === s &&
  s.length > 0 &&
  s.length <= 512 &&
  s.isWellFormed() &&
  !Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
export const hostedId = (id: unknown) =>
  typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const unique = (values: readonly unknown[]) => new Set(values).size === values.length;
export function assertStatus(s: HostedRunnerStatus) {
  if (
    s?.v !== 1 ||
    s.stage !== "transcript_extraction" ||
    typeof s.enrolled !== "boolean" ||
    (s.transcript_verification !== undefined && typeof s.transcript_verification !== "boolean") ||
    !["off", "paused", "ready"].includes(s.runtime) ||
    !["runtime_off", "runner_update", "unverified", "ready"].includes(s.reason) ||
    ![s.repository, s.release_tag, s.release_sha].every((x) => x === null || label(x))
  )
    throw new Error("Unknown runner status.");
  return s;
}
export function runnerReady(s: HostedRunnerStatus | undefined) {
  return (
    s?.enrolled === true &&
    s.runtime === "ready" &&
    s.reason === "ready" &&
    !!s.repository &&
    /^[\w.-]+\/[\w.-]+$/.test(s.repository) &&
    !!s.release_tag &&
    !!s.release_sha &&
    /^[a-f0-9]{40}$/.test(s.release_sha)
  );
}
export function assertCatalog(c: HostedTranscriptCatalog) {
  if (
    !Array.isArray(c?.sources) ||
    !Array.isArray(c.presets) ||
    c.sources.length > 500 ||
    c.presets.length > 500 ||
    !c.sources.every((x) => label(x?.id) && label(x.label)) ||
    !c.presets.every((x) => hostedId(x?.id) && label(x.name)) ||
    ![c.sources, c.presets].every((rows) => unique(rows.map((x) => x.id)))
  )
    throw new Error("Unknown source list.");
  const binding = c.bound_preset_id ?? null;
  if (binding !== null && (!hostedId(binding) || !c.presets.some((p) => p.id === binding)))
    throw new Error("Unknown saved transcript binding.");
  return { ...c, bound_preset_id: binding };
}
export function assertPreview(p: Preview, source: string, preset: string) {
  if (
    p?.stage !== "transcript_extraction" ||
    p.context !== "interactive" ||
    p.source_id !== source ||
    !label(p.source_label) ||
    !label(p.source_revision) ||
    (preset && p.preset_id !== preset) ||
    !(p.preset_id === null
      ? p.preset_name === null && p.preset_revision === null
      : hostedId(p.preset_id) &&
        label(p.preset_name) &&
        Number.isSafeInteger(p.preset_revision) &&
        Number(p.preset_revision) > 0) ||
    !["ready_to_confirm", "runtime_off", "runner_update", "no_preset", "no_eligible_routes"].includes(p.capability) ||
    !Array.isArray(p.required_data_classes) ||
    !unique(p.required_data_classes) ||
    !p.required_data_classes.every((c) => DATA_CLASSES.includes(c)) ||
    !["transcripts", "identity", "project_vocabulary"].every((c) => p.required_data_classes.some((x) => x === c)) ||
    JSON.stringify(p.possible_fields) !== JSON.stringify(TRANSCRIPT_FIELDS) ||
    !Array.isArray(p.candidates) ||
    p.candidates.length > 32 ||
    !p.candidates.every(
      (c, i) =>
        c?.position === i &&
        hostedId(c.connection_id) &&
        label(c.name) &&
        Object.hasOwn(AI_PROTOCOLS, c.provider) &&
        AI_PROTOCOLS[c.provider].some((pr) => pr === c.protocol) &&
        label(c.model) &&
        (c.account_pool_label === null || label(c.account_pool_label)) &&
        (c.upstream_label === null || label(c.upstream_label)) &&
        [
          "disabled",
          "unsupported",
          "unverified_pool",
          "unknown_billing",
          "paid_not_allowed",
          "terms_not_verified",
          "scope_not_approved",
          "eligible",
        ].includes(c.status) &&
        ["unknown", "known_nonbillable", "paid"].includes(c.billing) &&
        ["unknown", "blocked", "verified"].includes(c.terms) &&
        JSON.stringify(c.possible_data_classes) === JSON.stringify(p.required_data_classes) &&
        (c.status !== "eligible" ||
          (c.terms === "verified" &&
            c.billing === "known_nonbillable" &&
            label(c.account_pool_label) &&
            label(c.upstream_label))),
    ) ||
    !unique(p.candidates.map((c) => c.connection_id)) ||
    (p.capability === "ready_to_confirm"
      ? !hostedId(p.preview_id) ||
        !Number.isSafeInteger(p.expires_ms) ||
        !p.preset_id ||
        !p.candidates.some((c) => c.status === "eligible")
      : p.preview_id !== null || p.expires_ms !== null)
  )
    throw new Error("Unknown permission preview.");
  return p;
}
export function assertRun(r: HostedRunView, id?: string) {
  if (
    !hostedId(r?.id) ||
    r.stage !== "transcript_extraction" ||
    (id !== undefined && r.id !== id) ||
    !["pending", "running", "held", "blocked", "complete", "cancelled"].includes(r.state)
  )
    throw new Error("Unknown hosted receipt.");
  return r;
}
