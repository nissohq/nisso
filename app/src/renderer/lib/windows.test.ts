import { LIFECYCLE_EVENT } from '../hooks/useBotNames'
import { followOtherWindows } from './windows'

const peers: FakeChannel[] = []
class FakeChannel {
  onmessage: ((e: unknown) => void) | null = null
  sent: unknown[] = []
  constructor() {
    peers.push(this)
  }
  postMessage(m: unknown) {
    this.sent.push(m)
  }
}

test('what changes in one window reaches the others', () => {
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  followOtherWindows()
  const [channel] = peers
  const heard = vi.fn()
  window.addEventListener(LIFECYCLE_EVENT, heard)

  window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
  expect(channel.sent).toHaveLength(1)
  expect(heard).toHaveBeenCalledTimes(1)
  // Another window's change is told here, and not sent back.
  channel.onmessage!({})
  expect(heard).toHaveBeenCalledTimes(2)
  expect(channel.sent).toHaveLength(1)

  window.localStorage.setItem('nisso.chatFontSize', '17')
  window.dispatchEvent(new StorageEvent('storage', { key: 'nisso.chatFontSize' }))
  expect(document.documentElement.style.getPropertyValue('--chat-font-size')).toBe('17px')
})
