// Chat font size: a per-machine preference kept in localStorage and applied as a CSS variable.
export const CHAT_FONT_SIZES = [
  { value: 12 },
  { value: 13 },
  { value: 15 },
  { value: 17 }
] as const

export const DEFAULT_CHAT_FONT_SIZE = 13
export const CHAT_FONT_KEY = 'nisso.chatFontSize'

export function loadChatFontSize(): number {
  try {
    const n = Number(window.localStorage.getItem(CHAT_FONT_KEY))
    if (CHAT_FONT_SIZES.some((s) => s.value === n)) return n
  } catch {
    /* no storage */
  }
  return DEFAULT_CHAT_FONT_SIZE
}

export function applyChatFontSize(px: number): void {
  document.documentElement.style.setProperty('--chat-font-size', `${px}px`)
}

export function saveChatFontSize(px: number): void {
  applyChatFontSize(px)
  try {
    window.localStorage.setItem(CHAT_FONT_KEY, String(px))
  } catch {
    /* no storage */
  }
}
