import { type FormEvent, useRef, useState } from "react";
import { supportedCatalog, validLabel } from "../editorOptions";
import type { ConnectionEditorProps } from "../types/editors";
import { useSaveEditor } from "./useSaveEditor";

export function useConnectionEditor({ catalog, onSave }: ConnectionEditorProps) {
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [protocol, setProtocol] = useState("");
  const [account, setAccount] = useState("");
  const [enabled, setEnabled] = useState(true);
  const keyInput = useRef<HTMLInputElement>(null);
  const save = useSaveEditor();
  const options = supportedCatalog(catalog);
  const providers = [...new Set(options.map((o) => o.provider))];
  const models = [...new Set(options.filter((o) => o.provider === provider).map((o) => o.model))];
  const protocols = [
    ...new Set(options.filter((o) => o.provider === provider && o.model === model).map((o) => o.protocol)),
  ];

  function clearKey() {
    if (keyInput.current) keyInput.current.value = "";
  }

  function chooseProvider(value: string) {
    clearKey();
    setProvider(value);
    setAccount("");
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

  function chooseAccount(value: string) {
    clearKey();
    setAccount(value);
  }

  function chooseModel(value: string) {
    setModel(value);
    const nextProtocols = [
      ...new Set(options.filter((o) => o.provider === provider && o.model === value).map((o) => o.protocol)),
    ];
    setProtocol(nextProtocols.length === 1 ? (nextProtocols[0] ?? "") : "");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.pending) return;
    save.clear();
    const route = options.find((o) => o.provider === provider && o.model === model && o.protocol === protocol);
    if (!route || !validLabel(name)) {
      save.reject("Enter a name and choose a supported provider, model, and protocol.");
      return;
    }
    if (provider === "cloudflare" && !/^[a-f0-9]{32}$/i.test(account.trim())) {
      save.reject("Enter the 32-character Cloudflare account ID.");
      return;
    }
    const key = keyInput.current?.value;
    if (!key || !/^[!-~]{1,8192}$/.test(key)) {
      save.reject("Enter a key without spaces or line breaks.");
      return;
    }
    clearKey();
    void save.submit(
      async () => {
        await onSave({
          name: name.trim(),
          provider: route.provider,
          model: route.model,
          protocol: route.protocol,
          account_id: provider === "cloudflare" ? account.trim().toLowerCase() : null,
          enabled,
          key,
        });
        setName("");
        chooseProvider("");
        setEnabled(true);
      },
      "Connection saved.",
      "Couldn't save the connection. Check your details and re-enter the key to retry.",
    );
  }

  return {
    name,
    setName,
    provider,
    chooseProvider,
    model,
    chooseModel,
    protocol,
    setProtocol,
    account,
    chooseAccount,
    enabled,
    setEnabled,
    providers,
    models,
    protocols,
    keyInput,
    save,
    submit,
  };
}
