// For tests: a Tailscale CLI that keeps a `serve` configuration, as 1.104.2 does.
import type { Exec } from './tailscale'

type Handlers = Record<string, { Proxy?: string; Path?: string }>

export class FakeTailscaleCli {
  name = 'mac.tail.ts.net'
  running = true
  certs = true
  /** null: Funnel is not allowed. */
  ports: string | null = '443,8443,10000'
  link = 'https://login.tailscale.com/f/funnel?node=n1'
  web: Record<string, { Handlers: Handlers }> = {}
  tcp: Record<string, unknown> = {}
  funnel: Record<string, boolean> = {}
  foreground: Record<string, unknown> | undefined
  /** `serve status` cannot be read. */
  unreadable = false
  readonly changes: string[][] = []
  /** Changes at the same time, at most. */
  most = 0
  private now = 0

  readonly exec: Exec = async (_file, args) => {
    if (args[0] === 'status') return { stdout: JSON.stringify(this.status()) }
    if (args[1] === 'status') {
      if (this.unreadable) throw new Error('cannot connect to the daemon')
      return { stdout: JSON.stringify(this.config()) }
    }
    this.changes.push(args)
    this.most = Math.max(this.most, ++this.now)
    await new Promise((r) => setTimeout(r, 1))
    try {
      return this.change(args)
    } finally {
      this.now--
    }
  }

  /** Of one that does not run the real CLI prints an empty one, without an error; what was kept is there again once it runs. */
  config(): object {
    if (!this.running) return {}
    return {
      ...(Object.keys(this.tcp).length ? { TCP: { ...this.tcp } } : {}), ...(Object.keys(this.web).length ? { Web: structuredClone(this.web) } : {}),
      ...(Object.keys(this.funnel).length ? { AllowFunnel: { ...this.funnel } } : {}), ...(this.foreground ? { Foreground: this.foreground } : {})
    }
  }

  serve(port: number, proxy: string, path = '/'): void {
    this.tcp[port] = { HTTPS: true }
    ;(this.web[`${this.name}:${port}`] ??= { Handlers: {} }).Handlers[path] = { Proxy: proxy }
  }

  private status(): object {
    const CapMap = this.ports === null ? {} : { funnel: null, [`https://tailscale.com/cap/funnel-ports?ports=${this.ports}`]: null }
    return { BackendState: this.running ? 'Running' : 'Stopped', CertDomains: this.certs ? [this.name] : null, Self: { UserID: 7, DNSName: `${this.name}.`, CapMap }, User: { '7': { LoginName: 'g@x' } } }
  }

  private change(args: string[]): { stdout: string } {
    const port = Number(args.find((a) => a.startsWith('--https='))!.slice(8))
    const key = `${this.name}:${port}`
    if (args.at(-1) === 'off') {
      delete this.tcp[port]
      delete this.web[key]
      delete this.funnel[key]
      return { stdout: '' }
    }
    if (args[0] === 'funnel' && this.ports === null) {
      throw Object.assign(new Error('killed'), { killed: true, stdout: `\nFunnel is not enabled on your tailnet.\nTo enable, visit:\n\n\t ${this.link}\n\n`, stderr: '' })
    }
    this.serve(port, args.at(-1)!)
    if (args[0] === 'funnel') this.funnel[key] = true
    return { stdout: '' }
  }
}
