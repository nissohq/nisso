import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { IPC } from '../shared/ipc'
import { passOn } from './live'

it('a chat\'s answer, question and end, the inbox and the connection go to everybody who looks, until it ends', () => {
  const chat = new EventEmitter()
  const connection = new EventEmitter()
  const inbox = Object.assign(new EventEmitter(), { items: () => [{ id: 1 }] })
  const send = vi.fn()
  const end = passOn({ chat, connection, inbox }, { send })
  const e = { storedId: 's', type: 'message.delta', payload: { text: 'OK' } }
  chat.emit('event', e)
  chat.emit('request', 's', { id: 'r' })
  chat.emit('settled', 's', 'r')
  chat.emit('status', 'live')
  connection.emit('state', { server: 'up' })
  inbox.emit('changed')
  const all = [
    [IPC.chatEvent, e],
    [IPC.chatRequest, 's', { id: 'r' }],
    [IPC.chatEvent, { storedId: 's', type: 'request.cancel', payload: { id: 'r' } }],
    [IPC.chatStatusChanged, 'live'],
    [IPC.conn, { server: 'up' }],
    [IPC.inboxChanged, [{ id: 1 }]]
  ]
  expect(send.mock.calls).toEqual(all)
  end()
  chat.emit('event', e)
  inbox.emit('changed')
  expect(send).toHaveBeenCalledTimes(all.length)
})
