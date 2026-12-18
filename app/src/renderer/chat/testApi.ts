import { act } from '@testing-library/react'
import type { ChatEvent, ChatStatus, ChatUsage, ContextBreakdownData, OlderPage, OpenedSession, ServerRequest, SessionSkill, SlashCommandInfo, SlashResult, StoredRow } from '../../shared/chat'
import type { NissoApi, UploadOpts } from '../../shared/ipc'

// Test-only helper: a `window.nisso` mock with push channels for chat events, requests and status.

export const transcript: StoredRow[] = [
  { id: 1, role: 'user', content: 'Sum up the report!', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 },
  {
    id: 2, role: 'assistant', content: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_010,
    reasoning: 'I have to open the report file.',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '~/report-w47.md' }) } }]
  },
  { id: 3, role: 'tool', content: 'REPORT-CONTENT', tool_calls: null, tool_name: 'read_file', tool_call_id: 'call_1', timestamp: 1_700_000_011 },
  { id: 4, role: 'assistant', content: 'The report **in short**: 4,210 visitors.', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_020 }
]

export function opened(storedId: string, extra: Partial<OpenedSession> = {}): OpenedSession {
  return { storedId, profile: 'default', title: 'Report', rows: [], hasOlder: false, running: false, readOnly: false, pending: [], ...extra }
}

export function mockChatApi(open: Partial<OpenedSession> = {}) {
  const events = new Set<(e: ChatEvent) => void>()
  const requests = new Set<(id: string, r: ServerRequest) => void>()
  const statuses = new Set<(s: ChatStatus) => void>()
  const api = {
    openExternal: vi.fn(async () => {}),
    chatOpen: vi.fn(async (id: string) => opened(id, { rows: transcript, ...open })),
    chatOlder: vi.fn(async (): Promise<OlderPage> => ({ rows: [], hasOlder: false })),
    chatCreate: vi.fn(async () => opened('new1', { title: null })),
    chatSubmit: vi.fn(async (): Promise<{ status: string }> => ({ status: 'streaming' })),
    chatUpload: vi.fn(async (_b: Uint8Array, name: string) => ({ path: `/h/uploads/web-1-${name}`, size: 3 })),
    chatUploadFile: vi.fn(async (f: File, _p: string, _o: UploadOpts) => ({ path: `/h/uploads/web-1-${f.name}`, size: 3 })),
    chatForgetFile: vi.fn(async (_path: string) => {}),
    chatSteer: vi.fn(async (): Promise<{ status: string }> => ({ status: 'queued' })),
    sessionUpdate: vi.fn(async () => {}),
    sessionDelete: vi.fn(async () => {}),
    chatInterrupt: vi.fn(async () => ({ status: 'interrupted' })),
    chatRespond: vi.fn(async () => {}),
    chatClose: vi.fn(async () => {}),
    chatLearnedSkills: vi.fn(async (): Promise<SessionSkill[]> => []),
    chatUsage: vi.fn(async (): Promise<ChatUsage> => ({ contextUsed: 0, contextMax: 0, input: 0, output: 0, reasoning: 0, calls: 0, compressions: 0 })),
    chatContextBreakdown: vi.fn(async (): Promise<ContextBreakdownData> => ({ categories: [], contextUsed: 0, contextMax: 0, estimated: false })),
    chatCommands: vi.fn(async (): Promise<SlashCommandInfo[]> => []),
    chatSlash: vi.fn(async (): Promise<SlashResult> => ({ kind: 'output', text: '' })),
    chatStatus: vi.fn(async () => 'live' as ChatStatus),
    chatImage: vi.fn(async () => 'data:image/png;base64,YWJj'),
    onChatEvent: vi.fn((cb: (e: ChatEvent) => void) => {
      events.add(cb)
      return () => void events.delete(cb)
    }),
    onChatRequest: vi.fn((cb: (id: string, r: ServerRequest) => void) => {
      requests.add(cb)
      return () => void requests.delete(cb)
    }),
    onChatStatus: vi.fn((cb: (s: ChatStatus) => void) => {
      statuses.add(cb)
      return () => void statuses.delete(cb)
    })
  }
  window.nisso = api as unknown as NissoApi
  return {
    api,
    emit: (type: string, payload: any = {}, storedId = 's1') =>
      act(() => {
        for (const cb of events) cb({ storedId, type, payload })
      }),
    request: (req: ServerRequest, storedId = 's1') =>
      act(() => {
        for (const cb of requests) cb(storedId, req)
      }),
    status: (s: ChatStatus) =>
      act(() => {
        for (const cb of statuses) cb(s)
      })
  }
}
