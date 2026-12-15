import { Check, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { LocalizedError } from '../../../shared/i18n/errors'
import { isUnlimited, UNLIMITED, type ShareMemory, type ShareRules } from '../../../shared/sharing'
import type { SharingSource } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Btn, Group, Row, Select, Switch } from '../ui'
import './sharing.css'

const LIMITS = [10, 20, 50, 100, 200, 500, 1000, 2000, UNLIMITED]

/** What a new share allows until the owner says otherwise. */
export const defaultRules = (source: SharingSource): ShareRules => ({
  memory: source.memoryShareable ? 'shared' : 'own',
  guestMcp: false,
  folder: null,
  terminal: false,
  webSearch: false,
  mcp: [],
  dailyLimit: 50
})

const MODE_KEY: Record<ShareMemory, string> = {
  shared: 'sharing.rules.mode.shared.label',
  read: 'sharing.rules.mode.read.label',
  own: 'sharing.rules.mode.own.label'
}
const MODE_DESC_KEY: Record<ShareMemory, string> = {
  shared: 'sharing.rules.mode.shared.desc',
  read: 'sharing.rules.mode.read.desc',
  own: 'sharing.rules.mode.own.desc'
}

export const baseName = (path: string): string => path.split('/').filter(Boolean).pop() ?? path
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

/** What a guest may do with a bot, with a summary in words beside it. */
export function RulesForm({
  value: given,
  source,
  guest,
  taken = [],
  share,
  disabled,
  onChange,
  onChoosing
}: {
  value: ShareRules
  source: SharingSource
  /** What the guest is called. */
  guest: string
  /** Folders that other bots of the same invite get; the app itself knows of those in use. */
  taken?: string[]
  /** The share these are the rules of, if there is one yet. */
  share?: string
  /** Nothing can be changed: it is being saved. */
  disabled?: boolean
  onChange: (rules: ShareRules) => void
  /** Whether a folder is being chosen. */
  onChoosing?: (on: boolean) => void
}) {
  const { t } = useT()
  const id = useId()
  const [checking, setChecking] = useState(false)
  const [folderError, setFolderError] = useState<string | null>(null)
  // Memory that cannot be shared any more: what is shown is what would be saved.
  const fallen = !source.memoryShareable && given.memory !== 'own'
  const value: ShareRules = fallen ? { ...given, memory: 'own' } : given
  // The owner can go on switching while the folder is being chosen.
  const now = useRef({ value, onChange })
  now.current = { value, onChange }
  /** Grows when the owner no longer wants the folder being chosen. */
  const choice = useRef(0)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => void (live.current = false)
  }, [])

  useEffect(() => {
    onChoosing?.(checking)
    return () => onChoosing?.(false)
  }, [checking, onChoosing])
  useEffect(() => {
    if (fallen) now.current.onChange(now.current.value)
  }, [fallen])

  const patch = (p: Partial<ShareRules>) => onChange({ ...value, ...p })

  const pickFolder = async () => {
    if (checking) return
    const mine = ++choice.current
    const wanted = () => live.current && mine === choice.current
    setChecking(true)
    setFolderError(null)
    try {
      const path = await window.nisso.sharingPickFolder()
      if (path === null || !wanted()) return
      if (taken.some((p) => overlaps(p, path))) throw new LocalizedError('sharing.folderTaken')
      const refused = await window.nisso.sharingCheckFolder(path, share)
      if (!wanted()) return
      if (refused !== null) return setFolderError(errorText(refused))
      const { value: v, onChange: change } = now.current
      change({ ...v, folder: { path, write: v.folder?.write ?? false } })
    } catch (e) {
      if (wanted()) setFolderError(errorText(e))
    } finally {
      if (wanted()) setChecking(false)
    }
  }
  const toggleFolder = () => {
    if (!value.folder) return void pickFolder()
    choice.current++
    setChecking(false)
    setFolderError(null)
    patch({ folder: null, terminal: false })
  }

  const folder = value.folder
  const modes: ShareMemory[] = source.memoryShareable ? ['shared', 'read', 'own'] : ['own']
  const servers = [...source.mcp, ...value.mcp.filter((m) => !source.mcp.includes(m))]
  const limits = [...new Set([...LIMITS, value.dailyLimit])].sort((a, b) => a - b)
  const terminal = folder !== null && value.terminal

  const inFolder = folder ? { folder: baseName(folder.path) } : {}
  const summary: [boolean, string][] = [
    [value.memory !== 'own', value.memory !== 'own' ? t('sharing.can.knows') : t('sharing.cannot.knows')],
    [value.memory === 'shared', value.memory === 'shared' ? t('sharing.can.teaches') : t('sharing.cannot.teaches')],
    [folder !== null, !folder ? t('sharing.cannot.reads') : folder.write ? t('sharing.can.writes', inFolder) : t('sharing.can.reads', inFolder)],
    ...(folder && !folder.write ? [[false, t('sharing.cannot.writes')] as [boolean, string]] : []),
    [terminal, terminal ? t('sharing.can.runs', inFolder) : t('sharing.cannot.runs')],
    [value.webSearch, value.webSearch ? t('sharing.can.searches') : t('sharing.cannot.searches')],
    [value.guestMcp, value.guestMcp ? t('sharing.can.guestMcp') : t('sharing.cannot.guestMcp')],
    ...servers.map((name): [boolean, string] => (value.mcp.includes(name) ? [true, t('sharing.can.mcp', { name })] : [false, t('sharing.cannot.mcp', { name })]))
  ]

  return (
    <div className="sh-rules">
      <fieldset className="sh-form" disabled={disabled} aria-label={t('sharing.rules.title', { bot: source.name })}>
        <Group title={t('sharing.rules.memory')} desc={source.memoryShareable ? t('sharing.rules.memoryDesc', { guest }) : t('sharing.rules.onlyOwn', { guest })}>
          <div role="radiogroup" aria-label={t('sharing.rules.memory')}>
            {modes.map((m) => (
              <label key={m} className="st-row sh-radio">
                <input type="radio" name={`${id}-memory`} checked={value.memory === m} onChange={() => patch({ memory: m })} />
                <span className="st-row-text">
                  <span className="st-row-label">{t(MODE_KEY[m])}</span>
                  <span className="st-row-desc">{t(MODE_DESC_KEY[m], { guest })}</span>
                </span>
              </label>
            ))}
          </div>
        </Group>

        <Group title={t('sharing.rules.files')}>
          <Row label={t('sharing.rules.folder')} desc={t('sharing.rules.folderDesc')}>
            <Switch label={t('sharing.rules.folder')} checked={folder !== null} onChange={toggleFolder} />
          </Row>
          {folderError && (
            <p className="st-note st-note-bad" role="alert">
              {folderError}
            </p>
          )}
          {folder && (
            <>
              <Row label={<span className="sh-path">{folder.path}</span>}>
                <Btn onClick={() => void pickFolder()}>{t('sharing.rules.otherFolder')}</Btn>
              </Row>
              <Row label={t('sharing.rules.write')} desc={t('sharing.rules.writeDesc')}>
                <Switch label={t('sharing.rules.write')} checked={folder.write} onChange={() => patch({ folder: { ...folder, write: !folder.write } })} />
              </Row>
            </>
          )}
        </Group>

        <Group title={t('sharing.rules.tools')}>
          <Row label={t('sharing.rules.terminal')} desc={folder ? t('sharing.rules.terminalDesc') : t('sharing.rules.terminalNoFolder')}>
            <Switch label={t('sharing.rules.terminal')} checked={terminal} disabled={!folder} onChange={() => patch({ terminal: !value.terminal })} />
          </Row>
          <Row label={t('sharing.rules.web')} desc={t('sharing.rules.webDesc')}>
            <Switch label={t('sharing.rules.web')} checked={value.webSearch} onChange={() => patch({ webSearch: !value.webSearch })} />
          </Row>
        </Group>

        {servers.length > 0 && (
          <Group title={t('sharing.rules.mcp')} desc={t('sharing.rules.mcpDesc')}>
            {servers.map((name) => {
              const on = value.mcp.includes(name)
              return (
                <Row key={name} label={name} desc={source.mcp.includes(name) ? t('sharing.rules.mcpRights') : t('sharing.rules.mcpGone')}>
                  <Switch label={name} checked={on} onChange={() => patch({ mcp: on ? value.mcp.filter((m) => m !== name) : [...value.mcp, name] })} />
                </Row>
              )
            })}
            {value.mcp.length > 0 && (
              <p className="st-note st-note-bad" role="note">
                {t('sharing.rules.mcpWarn')}
              </p>
            )}
          </Group>
        )}

        <Group title={t('sharing.rules.guestMcpTitle')} desc={t('sharing.rules.guestMcpDesc')}>
          <Row label={t('sharing.rules.guestMcp')}>
            <Switch label={t('sharing.rules.guestMcp')} checked={value.guestMcp} onChange={() => patch({ guestMcp: !value.guestMcp })} />
          </Row>
          {value.guestMcp && (
            <p className="st-note st-note-bad" role="note">
              {t('sharing.rules.guestMcpWarn')}
            </p>
          )}
        </Group>

        <Group title={t('sharing.rules.limits')}>
          <Row label={t('sharing.rules.daily')} desc={t('sharing.rules.dailyDesc')} htmlFor={`${id}-daily`}>
            <Select id={`${id}-daily`} value={value.dailyLimit} onChange={(e) => patch({ dailyLimit: Number(e.target.value) })}>
              {limits.map((n) => (
                <option key={n} value={n}>
                  {isUnlimited(n) ? t('sharing.rules.unlimited') : t('sharing.rules.messages', { count: n })}
                </option>
              ))}
            </Select>
          </Row>
          {isUnlimited(value.dailyLimit) && (
            <p className="st-note" role="note">
              {t('sharing.rules.unlimitedNote')}
            </p>
          )}
          <Row label={t('sharing.rules.ask')} desc={t('sharing.rules.askDesc')} />
        </Group>
      </fieldset>

      <aside className="sh-summary">
        <Summary title={t('sharing.can.title', { guest })} items={summary.filter((s) => s[0]).map((s) => s[1])} icon={<Check size={16} className="sh-ok" aria-hidden="true" />} none={t('sharing.can.none')} />
        <Summary title={t('sharing.cannot.title')} items={summary.filter((s) => !s[0]).map((s) => s[1])} icon={<X size={16} aria-hidden="true" />} dim />
      </aside>
    </div>
  )
}

function Summary({ title, items, icon, none, dim }: { title: string; items: string[]; icon: ReactNode; none?: string; dim?: boolean }) {
  const id = useId()
  if (items.length === 0 && !none) return null
  return (
    <>
      <h3 id={id}>{title}</h3>
      <ul aria-labelledby={id} className={dim ? 'sh-dim' : undefined}>
        {items.map((i) => (
          <li key={i}>
            {icon}
            <span>{i}</span>
          </li>
        ))}
        {items.length === 0 && <li>{none}</li>}
      </ul>
    </>
  )
}
