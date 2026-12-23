import { useRef, useState } from "react";
import type { AiConnection, AiConnectionDraft, AiModelOption, AiPreset } from "../../../../../shared/ai";
import { moveConnection, supportedCatalog, validLabel } from "../editorOptions";

export function useEditConnection(c: AiConnection, catalog: readonly AiModelOption[]) {
  const options = supportedCatalog(catalog);
  const [name, setName] = useState(c.name);
  const [provider, setProvider] = useState<string>(c.provider);
  const [model, setModel] = useState(c.model);
  const [protocol, setProtocol] = useState<string>(c.protocol);
  const [account, setAccount] = useState(c.account_id ?? "");
  const [enabled, setEnabled] = useState(c.enabled);
  const [error, setError] = useState("");
  const key = useRef<HTMLInputElement>(null);

  const providers = [...new Set(options.map((o) => o.provider))];
  const models = [...new Set(options.filter((o) => o.provider === provider).map((o) => o.model))];
  const protocols = [
    ...new Set(options.filter((o) => o.provider === provider && o.model === model).map((o) => o.protocol)),
  ];
  const route = options.find((o) => o.provider === provider && o.model === model && o.protocol === protocol);
  const newAccount = route?.provider === "cloudflare" ? account.trim().toLowerCase() : null;
  const keyRequired = route?.provider !== c.provider || newAccount !== c.account_id || !c.key_set;
  const nameError = validLabel(name)
    ? undefined
    : "Enter a name of 1–80 characters without tabs or invisible formatting.";

  function clear() {
    if (key.current) key.current.value = "";
  }

  function chooseProvider(value: string) {
    clear();
    setError("");
    setProvider(value);
    if (value !== c.provider) setAccount("");
    else setAccount(c.account_id ?? "");
    const nextModels = [...new Set(options.filter((o) => o.provider === value).map((o) => o.model))];
    const autoModel = nextModels.length === 1 ? (nextModels[0] ?? "") : "";
    setModel(autoModel);
    if (autoModel) {
      const nextProtocols = [
        ...new Set(options.filter((o) => o.provider === value && o.model === autoModel).map((o) => o.protocol)),
      ];
      setProtocol(nextProtocols.length === 1 ? (nextProtocols[0] ?? "") : "");
    } else {
      setProtocol("");
    }
  }

  function chooseModel(value: string) {
    setError("");
    setModel(value);
    const nextProtocols = [
      ...new Set(options.filter((o) => o.provider === provider && o.model === value).map((o) => o.protocol)),
    ];
    setProtocol(nextProtocols.length === 1 ? (nextProtocols[0] ?? "") : "");
  }

  function draft(): AiConnectionDraft | null {
    setError("");
    const replacement = key.current?.value ?? "";
    if (!route || nameError) {
      setError("Enter a valid name and choose a supported provider, model, and protocol.");
      return null;
    }
    if (newAccount !== null && !/^[0-9a-f]{32}$/.test(newAccount)) {
      setError("Enter the 32-character Cloudflare account ID.");
      return null;
    }
    if (keyRequired && !replacement) {
      setError("Enter a replacement credential for this provider or account.");
      return null;
    }
    if (replacement && !/^[!-~]{1,8192}$/.test(replacement)) {
      setError("Enter a key without spaces or line breaks.");
      return null;
    }
    clear();
    return {
      ...route,
      account_id: newAccount,
      name: name.trim(),
      enabled,
      ...(replacement ? { key: replacement } : {}),
    };
  }

  return {
    name,
    nameError,
    setName,
    provider,
    chooseProvider,
    model,
    chooseModel,
    protocol,
    setProtocol,
    providers,
    models,
    protocols,
    account,
    chooseAccount: (value: string) => {
      clear();
      setError("");
      setAccount(value);
    },
    enabled,
    setEnabled,
    key,
    route,
    keyRequired,
    error,
    draft,
  };
}

export function useEditPreset(p: AiPreset, connections: readonly AiConnection[]) {
  const [name, setName] = useState(p.name);
  const [ids, setIds] = useState([...p.connection_ids]);
  const options = connections.filter((c) => !c.deleted && !ids.includes(c.id));
  const readyRoutes = ids.filter((id) => {
    const c = connections.find((item) => item.id === id);
    return Boolean(c && !c.deleted && c.enabled && c.key_set);
  }).length;

  function add(id: string) {
    if (ids.length >= 32 || ids.includes(id)) return;
    if (!options.some((c) => c.id === id)) return;
    setIds([...ids, id]);
  }

  return {
    name,
    setName,
    ids,
    options,
    readyRoutes,
    add,
    move: (id: string, delta: -1 | 1) => setIds(moveConnection(ids, id, delta)),
    remove: (id: string) => setIds(ids.filter((x) => x !== id)),
  };
}
