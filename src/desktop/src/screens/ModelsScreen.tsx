import type { ModelInfo, ModelRole, ProviderInfo } from "@shared/protocol";
import {
  Button,
  Empty,
  Icon,
  Note,
  Panel,
  ScreenHeader,
  StatusPill,
  type PillTone,
} from "@/components/ui";
import { modelLabel } from "@/lib/format";
import { chatModels, findModel } from "@/state/catalogStore";
import { useCatalog, useCatalogStore, useConnection } from "@/state/context";

interface RoleRow {
  role: ModelRole;
  label: string;
  hint: string;
  optional: boolean;
}

const ROLES: RoleRow[] = [
  { role: "fast", label: "Fast", hint: "Everyday replies. Needs to be quick.", optional: false },
  { role: "deep", label: "Deep", hint: "Harder questions and long tasks.", optional: false },
  { role: "subagent", label: "Subagent", hint: "Background helper runs.", optional: true },
  { role: "embedding", label: "Embedding", hint: "Memory search.", optional: true },
];

const HEALTH: Record<ProviderInfo["health"]["state"], { tone: PillTone; label: string }> = {
  ok: { tone: "success", label: "Healthy" },
  down: { tone: "danger", label: "Unreachable" },
  disabled: { tone: "neutral", label: "Disabled" },
  unknown: { tone: "neutral", label: "Not checked" },
};

function ProviderRow({ provider }: { provider: ProviderInfo }) {
  const health = HEALTH[provider.health.state];
  return (
    <li className="row" data-testid={`provider-${provider.id}`}>
      <div className="row__main">
        <p className="row__title">
          {provider.id}
          {provider.isDefault ? <span className="tag">Default</span> : null}
        </p>
        <p className="row__meta">
          {provider.type}
          {provider.endpoint ? ` · ${provider.endpoint}` : ""}
          {provider.health.modelCount !== undefined
            ? ` · ${provider.health.modelCount} models`
            : ""}
          {provider.health.latencyMs !== undefined ? ` · ${provider.health.latencyMs} ms` : ""}
        </p>
        {provider.health.error ? <p className="row__error">{provider.health.error}</p> : null}
        {!provider.keyConfigured && provider.type !== "openai-compatible" ? (
          <p className="row__error">No API key is set for this provider.</p>
        ) : null}
      </div>
      <StatusPill tone={health.tone}>{health.label}</StatusPill>
    </li>
  );
}

function optionsFor(role: ModelRole, models: ModelInfo[]): ModelInfo[] {
  if (role === "embedding") return models.filter((model) => model.kind === "embedding");
  return chatModels(models);
}

function RolesPanel() {
  const catalog = useCatalogStore();
  const models = useCatalog((state) => state.models);
  const roles = useCatalog((state) => state.roles);
  const canEdit = useCatalog((state) => state.canEdit);
  const busy = useCatalog((state) => state.roleBusy);
  const error = useCatalog((state) => state.roleError);
  const restart = useCatalog((state) => state.restartRequired);

  return (
    <Panel title="Roles">
      {!roles ? (
        <Empty>Roles are not available from this server.</Empty>
      ) : (
        <ul className="rows">
          {ROLES.map(({ role, label, hint, optional }) => {
            const assigned = roles[role];
            const options = optionsFor(role, models);
            const known = findModel(models, assigned);
            return (
              <li key={role} className="row">
                <div className="row__main">
                  <p className="row__title">{label}</p>
                  <p className="row__meta">{hint}</p>
                </div>
                {canEdit ? (
                  <select
                    className="select"
                    aria-label={`${label} model`}
                    value={assigned ?? ""}
                    disabled={busy !== null}
                    onChange={(event) =>
                      void catalog.getState().setRole(role, event.target.value || null)
                    }
                  >
                    {optional ? <option value="">Not set</option> : null}
                    {assigned && !known ? <option value={assigned}>{assigned}</option> : null}
                    {options.map((model) => (
                      <option key={model.ref} value={model.ref}>
                        {model.displayName} ({model.provider})
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="row__value mono">
                    {assigned ? (known?.displayName ?? modelLabel(assigned)) : "Not set"}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!canEdit && roles ? (
        <p className="settings-block__hint">This key cannot change roles. Use the admin key.</p>
      ) : null}
      {error ? (
        <Note tone="danger" title="Could not change the role">
          {error}
        </Note>
      ) : null}
      {restart ? (
        <Note tone="warning" title="Restart needed">
          Some of these changes only apply after the server restarts.
        </Note>
      ) : null}
    </Panel>
  );
}

function ModelsPanel() {
  const models = useCatalog((state) => state.models);
  const loaded = useCatalog((state) => state.loaded);
  const error = useCatalog((state) => state.error);
  const byProvider = new Map<string, ModelInfo[]>();
  for (const model of models) {
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
  }
  return (
    <Panel title="Models">
      {error ? <Note tone="danger">{error}</Note> : null}
      {loaded && models.length === 0 && !error ? <Empty>No models are configured.</Empty> : null}
      {[...byProvider.entries()].map(([provider, list]) => (
        <div key={provider} className="model-group">
          <h3 className="settings-block__title">{provider}</h3>
          <ul className="rows">
            {list.map((model) => (
              <li key={model.ref} className="row">
                <div className="row__main">
                  <p className="row__title">
                    {model.displayName}
                    {model.alias ? <span className="tag">{model.alias}</span> : null}
                  </p>
                  <p className="row__meta mono">{model.ref}</p>
                </div>
                <ul className="chips chips--small">
                  {model.kind !== "chat" ? <li className="chip">{model.kind}</li> : null}
                  {(model.capabilities ?? []).map((capability) => (
                    <li key={capability} className="chip">
                      {capability}
                    </li>
                  ))}
                  {model.contextWindow ? (
                    <li className="chip">{Math.round(model.contextWindow / 1000)}k context</li>
                  ) : null}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Panel>
  );
}

export function ModelsScreen() {
  const catalog = useCatalogStore();
  const connected = useConnection((state) => state.phase === "connected");
  const providers = useCatalog((state) => state.providers);
  const providersLoaded = useCatalog((state) => state.providersLoaded);
  const checking = useCatalog((state) => state.providersLoading);
  const problem = useCatalog((state) => state.providersError);

  return (
    <div className="screen">
      <ScreenHeader
        title="Models"
        subtitle="Which models Jarvis uses, and whether the providers behind them are reachable."
        actions={
          <Button
            icon={<Icon name="refresh" size={14} />}
            loading={checking}
            disabled={!connected}
            onClick={() => void catalog.getState().loadProviders(true)}
          >
            Test connections
          </Button>
        }
      />
      <div className="screen__column">
        <Panel title="Providers">
          {problem ? <Note tone="danger">{problem}</Note> : null}
          {providersLoaded && providers.length === 0 && !problem ? (
            <Empty>No providers are configured on the server.</Empty>
          ) : (
            <ul className="rows">
              {providers.map((provider) => (
                <ProviderRow key={provider.id} provider={provider} />
              ))}
            </ul>
          )}
          <div className="cli-hint">
            <p className="settings-block__hint">
              Adding or changing providers and API keys is done on the server so keys never pass
              through the app:
            </p>
            <pre className="cli-hint__code">
              npm run jarvis -- providers add --type anthropic --id claude --api-key-stdin
            </pre>
            <p className="settings-block__hint">
              See <code>providers</code> and <code>models</code> in the CLI guide for edit, remove
              and test.
            </p>
          </div>
        </Panel>
        <RolesPanel />
        <ModelsPanel />
        <Panel title="Model for one chat">
          <p className="settings-block__hint">
            To use a different model in a single conversation, pick it from the model button at the
            top of that chat. It is remembered for that chat only.
          </p>
        </Panel>
      </div>
    </div>
  );
}
