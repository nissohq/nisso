import type { ShareMemory } from '../../shared/sharing'
import type { ConnectionState } from '../../shared/sharing-guest'

// The words that go by a value, written out: a key that no source names counts as unused.

export const SHORT_KEY = {
  joining: 'guest.short.joining',
  connecting: 'guest.short.connecting',
  live: 'guest.short.live',
  unreachable: 'guest.short.unreachable',
  suspended: 'guest.short.suspended',
  expired: 'guest.short.expired',
  ended: 'guest.short.ended',
  tooOld: 'guest.short.tooOld',
  stranger: 'guest.short.stranger'
} as const satisfies Record<ConnectionState, string>

export const PILL_KEY = {
  joining: 'guest.pill.joining',
  connecting: 'guest.pill.connecting',
  live: 'guest.pill.live',
  unreachable: 'guest.pill.unreachable',
  suspended: 'guest.pill.suspended',
  expired: 'guest.pill.expired',
  ended: 'guest.pill.ended',
  tooOld: 'guest.pill.tooOld',
  stranger: 'guest.pill.stranger'
} as const satisfies Record<ConnectionState, string>

export const SUM_KEY = {
  shared: 'guest.sum.shared',
  read: 'guest.sum.read',
  own: 'guest.sum.own'
} as const satisfies Record<ShareMemory, string>

export const MEMORY_LABEL_KEY = {
  shared: 'guest.memory.shared.label',
  read: 'guest.memory.read.label',
  own: 'guest.memory.own.label'
} as const satisfies Record<ShareMemory, string>

export const MEMORY_DESC_KEY = {
  shared: 'guest.memory.shared.desc',
  read: 'guest.memory.read.desc',
  own: 'guest.memory.own.desc'
} as const satisfies Record<ShareMemory, string>
