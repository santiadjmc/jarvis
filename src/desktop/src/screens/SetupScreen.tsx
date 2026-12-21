import { useState, type FormEvent } from "react";
import { Button, Icon, Input, Panel, Switch } from "@/components/ui";
import { checkServerAddress } from "@/lib/address";
import { HaloMark } from "@/components/shell/HaloMark";
import { useConnection, useConnectionStore, useUi, useUiStore } from "@/state/context";

export function SetupScreen() {
  const store = useConnectionStore();
  const phase = useConnection((state) => state.phase);
  const storedUrl = useConnection((state) => state.url);
  const failure = useConnection((state) => state.failure);
  const performance = useUi((state) => state.performance);
  const insecure = useUi((state) => state.insecureLan);
  const ui = useUiStore();
  const [url, setUrl] = useState(storedUrl ?? "");
  const [key, setKey] = useState("");
  const [touched, setTouched] = useState(false);
  const busy = phase === "connecting";
  const check = url.trim() === "" ? null : checkServerAddress(url, insecure);
  const urlError =
    touched && url.trim() === "" ? "Enter the address of your server." : (check?.error ?? null);
  const keyError = touched && key.trim() === "" ? "Paste your API key." : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    const result = checkServerAddress(url, insecure);
    if (!result.url || key.trim() === "") return;
    void store.getState().connectWith(result.url, key.trim());
  };

  const paste = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) setKey(text);
    } catch {
      return;
    }
  };

  return (
    <div className="setup theme-halo">
      <div className="setup__hero" aria-hidden="true">
        <HaloMark size={132} animated={performance !== "off"} />
        <p className="setup__wordmark">Jarvis</p>
        <p className="setup__tagline">Your private assistant, on your own server.</p>
      </div>
      <Panel variant="glass" className="setup__card" aria-labelledby="setup-title">
        <h1 id="setup-title" className="setup__title">
          Connect to your server
        </h1>
        <p className="setup__lead">
          Enter the address of your Jarvis server and the API key it gave you. The key is kept in
          your system keychain.
        </p>
        {failure ? (
          <div className="banner banner--danger" role="alert">
            <Icon name="danger" size={18} />
            <div>
              <p className="banner__title">{failure.title}</p>
              <p className="banner__message">{failure.message}</p>
            </div>
          </div>
        ) : null}
        <form className="setup__form" onSubmit={submit} noValidate>
          <Input
            label="Server address"
            placeholder="https://jarvis.example.com"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            error={urlError}
            hint={check?.warning ?? "Use https://. The port is usually 3000."}
            disabled={busy}
            inputMode="url"
          />
          <Switch
            label="Allow insecure LAN"
            description="For plain http:// addresses on a network you trust."
            checked={insecure}
            onChange={(value) => ui.getState().setInsecureLan(value)}
            disabled={busy}
          />
          <Input
            label="API key"
            placeholder="Paste your key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            error={keyError}
            secret
            disabled={busy}
            trailing={
              <button
                type="button"
                className="field__action"
                onClick={() => void paste()}
                aria-label="Paste from clipboard"
                disabled={busy}
              >
                <Icon name="paste" size={16} />
              </button>
            }
          />
          <Button type="submit" variant="primary" size="lg" loading={busy}>
            {busy ? "Connecting" : "Connect"}
          </Button>
        </form>
      </Panel>
    </div>
  );
}
