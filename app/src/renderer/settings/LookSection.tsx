import { useEffect, useState } from 'react'
import type { ThemeSetting } from '../../shared/admin'
import { useT } from '../i18n/I18nProvider'
import { BACKGROUNDS, saveBackground, useBackground, type BackgroundId } from '../lib/background'
import { CHAT_FONT_SIZES, loadChatFontSize, saveChatFontSize } from '../lib/chatFont'
import { isMobile } from '../mobile/platform'
import { BackgroundSample } from '../ui/BackgroundPattern'
import { Group, Note, Row, Seg } from './ui'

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
      {/* The theme is the Mac's; the phone follows its own light or dark setting. */}
      {!isMobile() && <ThemeGroup />}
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
