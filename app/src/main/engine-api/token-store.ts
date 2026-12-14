import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface Tokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  provider: string
  userId: string
}

export interface TokenCrypto {
  encrypt(s: string): Buffer
  decrypt(b: Buffer): string
}

export class TokenStore {
  constructor(
    private readonly file: string,
    private readonly crypto: TokenCrypto
  ) {}

  load(): Tokens | null {
    try {
      if (!existsSync(this.file)) return null
      const t = JSON.parse(this.crypto.decrypt(readFileSync(this.file))) as Tokens
      if (typeof t?.accessToken !== 'string' || typeof t?.refreshToken !== 'string') return null
      return t
    } catch {
      return null
    }
  }

  save(t: Tokens): void {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, this.crypto.encrypt(JSON.stringify(t)), { mode: 0o600 })
  }

  clear(): void {
    rmSync(this.file, { force: true })
  }
}
