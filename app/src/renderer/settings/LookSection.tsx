import { useEffect, useState } from 'react'
import type { ThemeSetting } from '../../shared/admin'
import { EDGE_GLASS_DEFAULT } from '../../shared/edge'
import { useT } from '../i18n/I18nProvider'
import { BACKGROUNDS, saveBackground, useBackground, type BackgroundId } from '../lib/background'
import { CHAT_FONT_SIZES, loadChatFontSize, saveChatFontSize } from '../lib/chatFont'
import { isOnMac } from '../mobile/platform'
import { BackgroundSample } from '../ui/BackgroundPattern'
import { Group, Note, Row, Seg, Switch } from './ui'

/** Label keys of the chat font sizes, by pixel value (the labels in `lib/chatFont` stay as data). */
export const CHAT_FONT_LABEL_KEYS: Record<number, string> = {
  12: 'settings.look.size.small',
  13: 'settings.look.size.normal',
  15: 'settings.look.size.large',
  17: 'settings.look.size.xlarge'
}

const THEMES: { value: ThemeSetting; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.look.themes.system' },
  { value: 'light', labelKey: 'settings.look.themes.light' },
  { value: 'dark', labelKey: 'settings.look.themes.dark' }
]

const BACKGROUND_LABEL_KEYS: Record<BackgroundId, string> = {
  rings: 'settings.look.backgrounds.rings',
  mosaic: 'settings.look.backgrounds.mosaic',
  ringMosaic: 'settings.look.backgrounds.ringMosaic',
  ringGrid: 'settings.look.backgrounds.ringGrid',
  plain: 'settings.look.backgrounds.plain'
}

/** Light, dark or the Mac's setting; the main process applies it to every window. */
function ThemeGroup() {
  const { t } = useT()
  const [theme, setTheme] = useState<ThemeSetting | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      // A pick made before the answer arrived wins.
      .then((p) => live && setTheme((cur) => cur ?? p.theme ?? 'system'))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  const pick = (next: ThemeSetting) => {
    const before = theme
    setFailed(false)
    setTheme(next)
    window.nisso.setAppPrefs({ theme: next }).catch(() => {
      setTheme((cur) => (cur === next ? before : cur))
      setFailed(true)
    })
  }
  return (
    <Group title={t('settings.look.themeTitle')}>
      <Row label={t('settings.look.theme')} desc={t('settings.look.themeDesc')}>
        <Seg<string> label={t('settings.look.theme')} value={theme ?? ''} options={THEMES.map((x) => ({ value: x.value, label: t(x.labelKey) }))} onChange={(v) => pick(v as ThemeSetting)} />
      </Row>
      {failed && (
        <Note tone="bad" role="alert">
          {t('settings.look.themeFailed')}
        </Note>
      )}
    </Group>
  )
}

/** The tab at the side of the screen, above every app. */
function EdgeTabGroup() {
  const { t } = useT()
  const [on, setOn] = useState<boolean | null>(null)
  const [glass, setGlass] = useState<number | null>(null)
  /** Not on a Mac that only shows another machine's Nisso, nor when the app could not start: nothing answers there. */
  const [there, setThere] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      .then((p) => {
        if (!live) return
        setOn((cur) => cur ?? p.edgeTab !== false)
        setGlass((cur) => cur ?? p.edgeGlass ?? EDGE_GLASS_DEFAULT)
      })
      .catch(() => {})
    Promise.resolve()
      .then(() => window.nisso.edgeState?.())
      .catch(() => live && setThere(false))
    return () => {
      live = false
    }
  }, [])
  const toggle = () => {
    const next = !on
    setFailed(false)
    setOn(next)
    window.nisso.setAppPrefs({ edgeTab: next }).catch(() => {
      setOn(!next)
      setFailed(true)
    })
  }
  const pull = (next: number) => {
    setFailed(false)
    setGlass(next)
    window.nisso.setAppPrefs({ edgeGlass: next }).catch(() => setFailed(true))
  }
  if (!there) return null
  return (
    <Group title={t('settings.look.edgeTitle')}>
      <Row label={t('settings.look.edge')} desc={t('settings.look.edgeDesc')}>
        <Switch label={t('settings.look.edge')} checked={on ?? false} disabled={on === null} onChange={toggle} />
      </Row>
      {on && (
        <Row label={t('settings.look.edgeGlass')} desc={t('settings.look.edgeGlassDesc')}>
          <div className="st-range">
            <input type="range" min={0} max={100} step={5} value={glass ?? 0} disabled={glass === null} aria-label={t('settings.look.edgeGlass')} onChange={(e) => pull(Number(e.target.value))} />
            <span>{glass ?? 0}%</span>
          </div>
        </Row>
      )}
      {failed && (
        <Note tone="bad" role="alert">
          {t('settings.look.edgeFailed')}
        </Note>
      )}
    </Group>
  )
}

function BackgroundGroup() {
  const { t } = useT()
  const current = useBackground()
  return (
    <Group title={t('settings.look.background')} desc={t('settings.look.backgroundDesc')}>
      <div className="st-bgs" role="group" aria-label={t('settings.look.background')}>
        {BACKGROUNDS.map((id) => (
          <button key={id} type="button" className="st-bg" aria-pressed={id === current} onClick={() => saveBackground(id)}>
            <BackgroundSample id={id} />
            {t(BACKGROUND_LABEL_KEYS[id])}
          </button>
        ))}
      </div>
    </Group>
  )
}

/** Appearance: the theme, the background pattern and the chat font size with a live preview line. */
export function LookSection() {
  const { t } = useT()
  const [chatFont, setChatFont] = useState(loadChatFontSize)
  return (
    <>
      {/* The theme is the Mac's: the VPS's page has it too, and the phone follows its own light or dark setting. */}
      {isOnMac() && <ThemeGroup />}
      {isOnMac() && <EdgeTabGroup />}
      <BackgroundGroup />
      <Group title={t('settings.look.chat')}>
        <Row label={t('settings.look.fontSize')}>
          <Seg
            label={t('settings.look.fontSize')}
            value={chatFont}
            options={CHAT_FONT_SIZES.map((s) => ({ value: s.value as number, label: t(CHAT_FONT_LABEL_KEYS[s.value]) }))}
            onChange={(v) => {
              setChatFont(v)
              saveChatFontSize(v)
            }}
          />
        </Row>
        <Row label={<span style={{ fontSize: chatFont, fontWeight: 500, color: "var(--foreground)" }}>{t('settings.look.sample')}</span>} desc={t('settings.look.preview')} />
      </Group>
    </>
  )
}
