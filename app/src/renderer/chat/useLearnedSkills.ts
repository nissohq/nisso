import { useEffect, useState } from 'react'
import type { SessionSkill } from '../../shared/chat'
import type { ChatMessage } from './model'

/** Skills the engine's background review changed after turns of this conversation (reloaded when a review ends). */
export function useLearnedSkills(storedId: string | null, profile: string): SessionSkill[] {
  const [skills, setSkills] = useState<SessionSkill[]>([])
  useEffect(() => {
    setSkills([])
    if (!storedId) return
    let live = true
    const load = async () => {
      try {
        const list = await window.nisso.chatLearnedSkills(storedId, profile)
        if (live) setSkills(list)
      } catch {
        /* no card is better than an error about a card */
      }
    }
    void load()
    const off = window.nisso.onChatEvent((e) => {
      if (e?.storedId === storedId && e.type === 'review.summary') void load()
    })
    return () => {
      live = false
      off()
    }
  }, [storedId, profile])
  return skills
}

/** Each skill under the last finished reply that started before it changed (message id → skills). */
export function skillsByMessage(messages: ChatMessage[], skills: SessionSkill[]): Record<string, SessionSkill[]> {
  const out: Record<string, SessionSkill[]> = {}
  for (const k of skills) {
    const owner = messages.filter((m) => m.role === 'assistant' && m.status !== 'pending' && (m.createdAt ?? Infinity) <= k.at).at(-1)
    if (owner) (out[owner.id] ??= []).push(k)
  }
  return out
}
