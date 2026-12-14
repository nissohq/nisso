import { describe, it, expect } from 'vitest'
import { feedHealth, FEED_DOWN_AFTER_MS } from './feed-health'

describe('feedHealth', () => {
  it('live only when nothing is pending and the feed is live', () => {
    expect(feedHealth({ pending: false, feedLive: true, notLiveForMs: 0 })).toBe('live')
    expect(feedHealth({ pending: false, feedLive: true, notLiveForMs: 999_999 })).toBe('live')
  })
  it('connecting while seeding is pending or the feed reconnects, under 60 s', () => {
    expect(feedHealth({ pending: true, feedLive: true, notLiveForMs: 0 })).toBe('connecting')
    expect(feedHealth({ pending: false, feedLive: false, notLiveForMs: FEED_DOWN_AFTER_MS - 1 })).toBe('connecting')
  })
  it('down after 60 s without being live', () => {
    expect(FEED_DOWN_AFTER_MS).toBe(60_000)
    expect(feedHealth({ pending: false, feedLive: false, notLiveForMs: 60_000 })).toBe('down')
    expect(feedHealth({ pending: true, feedLive: true, notLiveForMs: 61_000 })).toBe('down')
  })
})
