import { createHash } from 'node:crypto'

/** `<userData>/onboarding-soul.json`: where the main bot's SOUL.md comes from, as hashes. */
export interface SoulMark {
  /** The text that the wizard wrote last. */
  sha256?: unknown
  /** The persona that an import wrote after that. */
  imported?: unknown
}

export interface SoulMarkFile {
  read<T>(fallback: T): T
  write(v: unknown): void
}

export const sha256 = (t: string | Buffer): string => createHash('sha256').update(t).digest('hex')

export const readSoulMark = (file: SoulMarkFile | undefined): SoulMark => file?.read<SoulMark | null>(null) ?? {}

export const markImportedPersona = (file: SoulMarkFile, text: string): void => file.write({ ...readSoulMark(file), imported: sha256(text) })
