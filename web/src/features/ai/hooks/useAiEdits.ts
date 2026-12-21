import { useRef, useState } from "react";
import type { AiConnection, AiConnectionDraft, AiModelOption, AiPreset } from "../../../../../shared/ai";
import { moveConnection, validLabel } from "../editorOptions";

export function useEditConnection(c: AiConnection, catalog: readonly AiModelOption[]) {
  const [name, setName] = useState(c.name);
  const [idx, setIdx] = useState(
    String(catalog.findIndex((o) => o.provider === c.provider && o.protocol === c.protocol && o.model === c.model)),
  );
  const [account, setAccount] = useState(c.account_id ?? "");
  const key = useRef<HTMLInputElement>(null);
  const route = catalog.find((_, i) => String(i) === idx);
  const newAccount = route?.provider === "cloudflare" ? account.trim().toLowerCase() : null;
  const keyRequired = route?.provider !== c.provider || newAccount !== c.account_id || !c.key_set;
  const nameError = validLabel(name)
    ? undefined
    : "Enter a name of 1–80 characters without tabs or invisible formatting.";
  function clear() {
    if (key.current) key.current.value = "";
  }
  function choose(value: string) {
    clear();
    if (catalog.find((_, i) => String(i) === value)?.provider !== route?.provider) setAccount("");
    setIdx(value);
  }
  function draft(): AiConnectionDraft | null {
    const replacement = key.current?.value ?? "";
    if (
      !route ||
      nameError ||
      (newAccount !== null && !/^[0-9a-f]{32}$/.test(newAccount)) ||
      (keyRequired && !replacement) ||
      (replacement && !/^[!-~]{1,8192}$/.test(replacement))
    )
      return null;
    clear();
    return {
      ...route,
      account_id: newAccount,
      name: name.trim(),
      enabled: c.enabled,
      ...(replacement ? { key: replacement } : {}),
    };
  }
  return {
    name,
    nameError,
    setName,
    idx,
    choose,
    account,
    chooseAccount: (value: string) => {
      clear();
      setAccount(value);
    },
    key,
    route,
    keyRequired,
    draft,
  };
}
export function useEditPreset(p: AiPreset, connections: readonly AiConnection[]) {
  const [name, setName] = useState(p.name);
  const [ids, setIds] = useState([...p.connection_ids]);
  const [candidate, setCandidate] = useState("");
  const options = connections.filter((c) => !c.deleted && !ids.includes(c.id));
  function add() {
    const chosen = options.find((c) => c.id === candidate);
    if (chosen && ids.length < 32) {
      setIds([...ids, chosen.id]);
      setCandidate("");
    }
  }
  return {
    name,
    setName,
    ids,
    candidate,
    setCandidate,
    options,
    add,
    move: (id: string, delta: -1 | 1) => setIds(moveConnection(ids, id, delta)),
    remove: (id: string) => setIds(ids.filter((x) => x !== id)),
  };
}
export function useAssignmentChoice() {
  const [value, setValue] = useState("");
  return { value, setValue };
}
