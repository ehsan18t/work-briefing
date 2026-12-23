// Manual operator only. No default action, credentials in argv, public endpoint or automatic deployment.
import { readFile, writeFile } from "node:fs/promises";
import {
  delegationPurpose,
  operatorInstallation,
  operatorRecoverHostedReceipt,
} from "../worker/src/ai_hosted_installation.ts";
import { seal, sha256 } from "../worker/src/crypto.ts";

try {
  const [mode, input, out, ...rest] = process.argv.slice(2);
  const env = process.env;
  if (mode === "prepare" && input && out && !rest.length) {
    // Keep confidential metadata and sealed capabilities local. Never open/modify an existing output.
    const e = JSON.parse(await readFile(input, "utf8"));
    for (const forbidden of [
      "githubDelegation",
      "workspaceDelegation",
      "controlTokenSha256",
      "settingsKeySha256",
      "receiptKeySha256",
    ])
      if (Object.hasOwn(e, forbidden)) throw Error();
    const required = (name) => {
      const v = env[name];
      if (!v) throw Error();
      return v;
    };
    const k = required("AI_HOSTED_DELEGATION_KEY_V1");
    Object.assign(e, {
      githubDelegation: await seal(k, delegationPurpose(e, "github"), required("AI_HOSTED_PREPARE_GITHUB_TOKEN")),
      workspaceDelegation: await seal(
        k,
        delegationPurpose(e, "workspace"),
        required("AI_HOSTED_PREPARE_WORKSPACE_TOKEN"),
      ),
      controlTokenSha256: await sha256(required("AI_HOSTED_CONTROL_TOKEN")),
      settingsKeySha256: await sha256(required("PROVIDER_CREDENTIALS_ENCRYPTION_KEY")),
      receiptKeySha256: await sha256(required("AI_HOSTED_RECEIPT_KEY_V1")),
    });
    const raw = JSON.stringify(e),
      digest = await sha256(raw);
    // evidence_json is exactly this string, NOT a pretty-printed reserialization of the object.
    await writeFile(
      out,
      JSON.stringify({
        digest,
        owner_id: e.ownerId,
        workspace_id: e.workspaceId,
        generation: e.generation,
        evidence_json: raw,
      }),
      { flag: "wx", mode: 0o600 },
    );
    process.stdout.write(`Prepared local sealed record. Independently verify before pinning SHA-256: ${digest}\n`);
  } else if ((mode === "validate" || mode === "apply") && !input && !out && !rest.length) {
    const r = await operatorInstallation(env, mode);
    process.stdout.write(`${r.state}; generation ${r.generation}\n`);
  } else if (mode === "recover" && input && !out && !rest.length) {
    const r = await operatorRecoverHostedReceipt(env, input);
    process.stdout.write(`${r.state}; generation ${r.generation}\n`);
  } else throw Error();
} catch {
  // Do not print raw HTTP errors, input JSON, SQL parameters, tokens, or secret values.
  console.error(
    "Hosted installation command did not complete. Check the offline operator checklist; do not remove enrollment fences.",
  );
  process.exitCode = 1;
}
