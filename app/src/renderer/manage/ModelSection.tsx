import { useEffect, useRef, useState } from "react";
import { ProviderLogo } from "../lib/providerLogos";
import { isVpsView } from '../mobile/platform'
import { useT } from "../i18n/I18nProvider";
import {
  adminErrorText,
  type ModelInfo,
  type ModelOptions,
} from "../../shared/admin";
import { isMacOnlyProvider } from "../../shared/onboarding";
import { isMobile } from "../mobile/platform";
import { AddProvider } from "./AddProvider";
import { ConfirmRow } from "./ConfirmRow";
import { formatContext } from "./formatContext";
import { useManagedProfile } from "./ManagedProfile";
import { Btn, Group, Note, Row, Select } from "../settings/ui";

type Stage =
  | null
  | { kind: "ask" }
  | { kind: "server"; message: string; provider: string; model: string };

/** `cards`: the Settings page look (card rows); otherwise the plain form used on a bot's Model tab. */
export function ModelSection({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT();
  const { profile } = useManagedProfile();
  const [info, setInfo] = useState<ModelInfo | null>(null);
  const [options, setOptions] = useState<ModelOptions | null>(null);
  const [modelFailed, setModelFailed] = useState(false);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [stage, setStage] = useState<Stage>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  /** A key or a local model is being set up: it sets the bot's model too, so nothing else may at the same time. */
  const [setup, setSetup] = useState(false);
  /** Which machine answers, when a VPS shares the bots; null: there is none. */
  const [place, setPlace] = useState<"mac" | "vps" | null>(null);
  const gen = useRef(0);

  useEffect(() => {
    let live = true;
    void Promise.resolve()
      .then(() => window.nisso.syncStatus?.())
      .then((s) => live && setPlace(s && (s.paired || s.here === "vps") ? s.here : null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const loadInfo = (g: number, p: string) =>
    window.nisso
      .adminModelInfo(p)
      .then((r) => g === gen.current && setInfo(r))
      .catch(() => g === gen.current && setInfo(null));

  const loadOptions = (g: number, p: string, resetSelection: boolean) =>
    window.nisso
      .adminModelOptions(p)
      .then((o) => {
        if (g !== gen.current) return;
        setOptions(o);
        if (resetSelection) {
          setProvider(o.provider);
          setModel(o.model);
        }
      })
      .catch(() => g === gen.current && resetSelection && setModelFailed(true));

  useEffect(() => {
    const g = ++gen.current;
    setInfo(null);
    setOptions(null);
    setModelFailed(false);
    setStage(null);
    setBusy(false);
    setSaved(false);
    setError(null);
    setAdding(false);
    setSetup(false);
    void loadInfo(g, profile);
    void loadOptions(g, profile, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);

  const unchanged =
    !!options && provider === options.provider && model === options.model;
  const models =
    options?.providers.find((p) => p.slug === provider)?.models ?? [];
  const modelChoices =
    model && !models.includes(model) ? [model, ...models] : models;

  const pickProvider = (slug: string) => {
    setProvider(slug);
    const p = options?.providers.find((x) => x.slug === slug);
    setModel(p?.isCurrent && options ? options.model : (p?.models[0] ?? ""));
    setStage(null);
    setSaved(false);
  };

  const send = (confirm: boolean, prov: string, mod: string) => {
    if (busy || setup) return;
    const g = gen.current;
    const p = profile;
    setBusy(true);
    setError(null);
    window.nisso
      .adminSetModel(prov, mod, confirm, p)
      .then((r) => {
        if (g !== gen.current) return;
        if ("confirmRequired" in r) {
          setStage({
            kind: "server",
            message: r.message,
            provider: prov,
            model: mod,
          });
          return;
        }
        setStage(null);
        setSaved(true);
        void loadInfo(g, p);
        void loadOptions(g, p, false);
      })
      .catch((e) => {
        if (g !== gen.current) return;
        setStage(null);
        setError(adminErrorText(e) || t('manage.failed'));
      })
      .finally(() => g === gen.current && setBusy(false));
  };

  const ctx = info ? formatContext(info.effectiveContextLength) : "";
  const caps = info
    ? Object.entries(info.capabilities ?? {}).filter(([, v]) => v === true).map(([k]) => k)
    : [];

  if (cards) {
    const providerName = options?.providers.find((p) => p.slug === (info?.provider ?? ""))?.name ?? info?.provider ?? "";
    const current = info ? [info.model, providerName, ctx && t('manage.model.context', { size: ctx })].filter(Boolean).join(" · ") : "…";
    const macOnly = !!place && !!info && isMacOnlyProvider(info.provider);
    return (
      <Group title={t('manage.model.title')}>
        {modelFailed ? (
          <Note>{t('common.unavailable')}</Note>
        ) : (
          <>
            <Row label={t('manage.model.current')} meta={current} />
            {macOnly && <Note tone={place === "vps" ? "bad" : undefined}>{t(place === "vps" ? 'manage.model.onVps' : 'manage.model.macOnly')}</Note>}
            {options && (
              <>
                <Row label={t('manage.model.provider')} htmlFor="st-model-provider">
                  <Select id="st-model-provider" disabled={busy || setup} value={provider} onChange={(e) => pickProvider(e.target.value)}>
                    {options.providers.map((p) => (
                      <option key={p.slug} value={p.slug}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </Row>
                <Row label={t('manage.model.model')} htmlFor="st-model-model">
                  <Select
                    id="st-model-model"
                    disabled={busy || setup}
                    value={model}
                    onChange={(e) => {
                      setModel(e.target.value);
                      setStage(null);
                      setSaved(false);
                    }}
                  >
                    {modelChoices.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </Select>
                </Row>
                <Row label={t('common.save')} desc={saved ? t('manage.newSessions') : t('manage.model.saveDesc')}>
                  <Btn disabled={busy || setup || !model || unchanged || stage !== null} onClick={() => setStage({ kind: "ask" })}>
                    {t('common.save')}
                  </Btn>
                </Row>
              </>
            )}
            {stage?.kind === "ask" && !busy && <ConfirmRow onYes={() => send(false, provider, model)} onNo={() => setStage(null)} />}
            {stage?.kind === "server" && !busy && <ConfirmRow text={stage.message} onYes={() => send(true, stage.provider, stage.model)} onNo={() => setStage(null)} />}
            {error && <Note tone="bad" role="alert">{error}</Note>}
            {!isMobile() && (
              <Row label={t('manage.model.add')} desc={t(isVpsView() ? 'manage.model.addDescVps' : 'manage.model.addDesc')}>
                <Btn disabled={setup} onClick={() => setAdding(!adding)}>{t(adding ? 'manage.model.addClose' : 'manage.model.add')}</Btn>
              </Row>
            )}
            {adding && (
              <AddProvider
                key={profile}
                profile={profile}
                disabled={busy}
                onBusy={(b) => {
                  setSetup(b);
                  if (b) setStage(null);
                }}
                onSaved={() => {
                  const g = ++gen.current;
                  setStage(null);
                  setSaved(false);
                  void loadInfo(g, profile);
                  void loadOptions(g, profile, true);
                }}
              />
            )}
          </>
        )}
      </Group>
    );
  }

  return (
    <section className="settings-sec">
      <h2 className="skill-title">{t('manage.model.title')}</h2>
      {modelFailed ? (
        <p className="muted-line">{t('common.unavailable')}</p>
      ) : (
        <>
          <p className="settings-current muted-line">
            {t('manage.model.current')}: <strong>{info?.model ?? "…"}</strong>{" "}
            <span>{info?.provider ?? ""}</span>
            {ctx && <span className="model-context">{t('manage.model.tokens', { size: ctx })}</span>}
          </p>
          {caps.length > 0 && (
            <p className="model-caps">
              {caps.map((c) => (
                <span key={c} className="model-cap">
                  {c}
                </span>
              ))}
            </p>
          )}
          {options && (
            <div className="settings-form">
              <label className="settings-field">
                <span>{t('manage.model.provider')}</span>
                <span className="settings-select-logo">
                  <ProviderLogo
                    slug={provider}
                    name={options.providers.find((p) => p.slug === provider)?.name}
                    size={16}
                  />
                  <select
                    className="sel"
                    disabled={busy}
                    value={provider}
                    onChange={(e) => pickProvider(e.target.value)}
                  >
                    {options.providers.map((p) => (
                      <option key={p.slug} value={p.slug}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </span>
              </label>
              <label className="settings-field">
                <span>{t('manage.model.model')}</span>
                <select
                  className="sel"
                  disabled={busy}
                  value={model}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setStage(null);
                    setSaved(false);
                  }}
                >
                  {modelChoices.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn"
                disabled={busy || !model || unchanged || stage !== null}
                onClick={() => setStage({ kind: "ask" })}
              >
                {t('common.save')}
              </button>
            </div>
          )}
          {stage?.kind === "ask" && !busy && (
            <ConfirmRow
              onYes={() => send(false, provider, model)}
              onNo={() => setStage(null)}
            />
          )}
          {stage?.kind === "server" && !busy && (
            <ConfirmRow
              text={stage.message}
              onYes={() => send(true, stage.provider, stage.model)}
              onNo={() => setStage(null)}
            />
          )}
          {error && (
            <p className="muted-line" role="alert">
              {error}
            </p>
          )}
          {saved && (
            <p className="muted-line">{t('manage.newSessions')}</p>
          )}
        </>
      )}
    </section>
  );
}
