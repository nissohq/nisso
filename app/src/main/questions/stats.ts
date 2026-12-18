import type { StateFile } from '../state-file'

const COUNTS = ['asked', 'answeredByBot', 'passedOn', 'timedOut', 'triaged'] as const
export type QuestionCount = (typeof COUNTS)[number]

/** `since`: ms, when the counting began. */
export type QuestionNumbers = { v: 1; since: number } & Record<QuestionCount, number>

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

function load(file: StateFile): QuestionNumbers {
  const raw = file.read<Partial<QuestionNumbers> | null>(null)
  const old = raw && typeof raw === 'object' && raw.v === 1 ? raw : {}
  const counts = Object.fromEntries(COUNTS.map((c) => [c, isCount(old[c]) ? old[c] : 0])) as Record<QuestionCount, number>
  return { v: 1, since: isCount(old.since) ? old.since : Date.now(), ...counts }
}

/** What became of the bots' questions, on this machine only. Numbers, never a text. */
export class QuestionStats {
  private readonly numbers: QuestionNumbers

  constructor(private readonly file: StateFile) {
    this.numbers = load(file)
  }

  count(what: QuestionCount): void {
    this.numbers[what]++
    this.file.write(this.numbers)
  }
}
