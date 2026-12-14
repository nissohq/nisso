import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'

/**
 * D17 self-signed mode (spec https pairing §7.3): when no ACME challenge can reach the box, the brain makes an ECDSA
 * P-256 certificate for the IP (2 years), Caddy loads it with `tls <cert> <key>` and the Mac pins its SPKI hash (read
 * over SSH). Node has no certificate builder, so the X.509 DER is assembled here (a fixed, minimal shape).
 */

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body])
const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts))
const int = (b: Buffer): Buffer => tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b)
const octet = (b: Buffer): Buffer => tlv(0x04, b)
const bool = (v: boolean): Buffer => tlv(0x01, Buffer.from([v ? 0xff : 0]))
const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'))
const bits = (b: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0]), b]))

function oid(dotted: string): Buffer {
  const p = dotted.split('.').map(Number)
  const out = [40 * p[0] + p[1]]
  for (const n of p.slice(2)) {
    const stack = [n & 0x7f]
    let v = n >> 7
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...stack)
  }
  return tlv(0x06, Buffer.from(out))
}

function time(d: Date): Buffer {
  const y = d.getUTCFullYear()
  const pad = (n: number) => String(n).padStart(2, '0')
  const body = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  // UTCTime up to 2049, GeneralizedTime after (RFC 5280 §4.1.2.5).
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y).slice(2)}${body}`)) : tlv(0x18, Buffer.from(`${y}${body}`))
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number))
  // IPv6: expand '::'.
  const [head, tail] = ip.includes('::') ? ip.split('::') : [ip, '']
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return Buffer.from(groups.flatMap((g) => {
    const n = parseInt(g || '0', 16)
    return [n >> 8, n & 0xff]
  }))
}

export interface SelfSigned {
  certPem: string
  keyPem: string
  /** base64 SHA-256 of the certificate's SubjectPublicKeyInfo: the Mac's pin (§8.2). */
  pin: string
  notAfter: number
}

const ECDSA_SHA256 = '1.2.840.10045.4.3.2'
const DAY = 24 * 3600_000

export function makeSelfSigned(host: string, now = Date.now(), days = 730): SelfSigned {
  const isAddr = isIP(host) !== 0
  if (!isAddr && !/^[a-z0-9.-]{1,253}$/i.test(host)) throw new Error('selfsign: bad host')
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const name = seq(set(seq(oid('2.5.4.3'), utf8(host))))
  const sigAlg = seq(oid(ECDSA_SHA256))
  const san = isAddr ? tlv(0x87, ipBytes(host)) : tlv(0x82, Buffer.from(host, 'ascii'))
  const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octet(value))
  const extensions = tlv(
    0xa3,
    seq(
      ext('2.5.29.17', false, seq(san)),
      ext('2.5.29.19', true, seq()),
      // keyUsage: digitalSignature.
      ext('2.5.29.15', true, tlv(0x03, Buffer.from([0x07, 0x80]))),
      // extKeyUsage: serverAuth.
      ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),
      ext('2.5.29.14', false, octet(createHash('sha1').update(spki).digest()))
    )
  )
  const notBefore = new Date(now - 3600_000)
  const notAfter = new Date(now + days * DAY)
  const serial = randomBytes(16)
  // Positive, and never a leading zero byte: DER refuses the padding (1 in 256 certificates would not parse).
  serial[0] = (serial[0] & 0x7f) | 0x40
  const tbs = seq(tlv(0xa0, int(Buffer.from([2]))), int(serial), sigAlg, name, seq(time(notBefore), time(notAfter)), name, spki, extensions)
  const signature = sign('sha256', tbs, privateKey)
  const der = seq(tbs, sigAlg, bits(signature))
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END CERTIFICATE-----\n`
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return { certPem, keyPem, pin: spkiPin(certPem), notAfter: Math.floor(notAfter.getTime() / 1000) * 1000 }
}

/** base64 SHA-256 of a certificate's SubjectPublicKeyInfo (PEM or DER). */
export function spkiPin(cert: string | Buffer): string {
  const x = new X509Certificate(cert)
  return createHash('sha256').update(x.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
}

export const PIN = /^[A-Za-z0-9+/]{43}=$/
