import { BrowserWindow } from 'electron'
import { createBroadcaster, type Broadcaster } from './broadcast'

export type { Broadcaster, Sink } from './broadcast'

/** The app's one broadcaster: every BrowserWindow plus the sinks (the phone bridge). */
export const broadcaster: Broadcaster = createBroadcaster(() => BrowserWindow.getAllWindows())
