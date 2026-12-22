import { useEffect, useState } from "react";
import { Button, Icon, Note, Panel } from "@/components/ui";
import { toBridgeError } from "@/lib/bridgeError";
import { releaseNotesUrl, type UpdateInfo, type UpdaterStatus } from "@/lib/updater";
import { useBridge, useConnection } from "@/state/context";

type Check =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "available"; update: UpdateInfo }
  | { kind: "installing"; update: UpdateInfo }
  | { kind: "failed"; message: string };

const NOTES_LIMIT = 600;

export function AboutSection() {
  const bridge = useBridge();
  const version = useConnection((state) => state.appVersion);
  const platform = useConnection((state) => state.platform);
  const [updater, setUpdater] = useState<UpdaterStatus | null>(null);
  const [check, setCheck] = useState<Check>({ kind: "idle" });
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    bridge.updater
      .status()
      .then((status) => live && setUpdater(status))
      .catch(() => live && setUpdater({ enabled: false, canInstall: false }));
    return () => {
      live = false;
    };
  }, [bridge]);

  const runCheck = async () => {
    setCheck({ kind: "checking" });
    try {
      const update = await bridge.updater.check();
      setCheck(update ? { kind: "available", update } : { kind: "current" });
    } catch (error) {
      setCheck({ kind: "failed", message: toBridgeError(error).message });
    }
  };

  const install = async (update: UpdateInfo) => {
    setCheck({ kind: "installing", update });
    try {
      await bridge.updater.install();
    } catch (error) {
      setCheck({ kind: "failed", message: toBridgeError(error).message });
    }
  };

  const open = (url: string) => {
    setLinkError(null);
    bridge.openExternal(url).catch((error: unknown) => {
      setLinkError(toBridgeError(error).message);
    });
  };

  const available = check.kind === "available" || check.kind === "installing" ? check.update : null;
  const notes = available?.notes?.trim();

  return (
    <Panel title="About">
      <dl className="about">
        <div>
          <dt>Version</dt>
          <dd>{version ? `Jarvis desktop ${version}` : "Unknown"}</dd>
        </div>
        <div>
          <dt>Platform</dt>
          <dd>{platform}</dd>
        </div>
      </dl>
      <div className="settings-form__actions">
        {updater?.enabled ? (
          <Button
            size="sm"
            icon={<Icon name="refresh" size={14} />}
            loading={check.kind === "checking"}
            disabled={check.kind === "installing"}
            onClick={() => void runCheck()}
          >
            Check for updates
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon name="external" size={14} />}
          onClick={() => open(releaseNotesUrl(available?.version ?? version))}
        >
          Release notes
        </Button>
      </div>
      {updater && !updater.enabled ? (
        <p className="settings-block__hint">
          This build does not update itself. Get new versions from the releases page.
        </p>
      ) : null}
      {check.kind === "current" ? (
        <p className="settings-block__hint" role="status">
          You are on the latest version.
        </p>
      ) : null}
      {available ? (
        <>
          <Note tone="info" title={`Version ${available.version} is available`}>
            {notes ? <span className="about__notes">{notes.slice(0, NOTES_LIMIT)}</span> : null}
          </Note>
          <div className="settings-form__actions">
            {updater?.canInstall ? (
              <Button
                size="sm"
                variant="primary"
                loading={check.kind === "installing"}
                onClick={() => void install(available)}
              >
                Install and restart
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={<Icon name="download" size={14} />}
                onClick={() => open(releaseNotesUrl(available.version))}
              >
                Download version {available.version}
              </Button>
            )}
          </div>
        </>
      ) : null}
      {check.kind === "failed" ? (
        <Note tone="danger" title="Could not update">
          {check.message}
        </Note>
      ) : null}
      {linkError ? (
        <Note tone="danger" title="Could not open the link">
          {linkError}
        </Note>
      ) : null}
    </Panel>
  );
}
