/** Abuse limits for the public booking endpoint (POST /api/public/book).
 *
 * Every public booking sends a Google Calendar invite from the owner's
 * calendar to the email typed in the form. Without limits anyone could fill
 * the calendar or send invites in the owner's name to strangers. This guard
 * caps booking attempts per email, per phone, per client address and in
 * total, and rejects simple form-filling bots through a hidden honeypot field.
 *
 * It does not prove that the person owns the email. Email confirmation is a
 * separate, later step (ai-agents issue 13, phase 1).
 *
 * Counters live in Firestore (shared across Cloud Run instances). Keys are
 * SHA-256 hashes, so no email, phone or IP address is stored in clear text.
 */
import crypto from 'node:crypto'
import net from 'node:net'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

// Defaults sized for low organic traffic. Each can be overridden by env.
export const DEFAULT_LIMITS = {
  email: [{ max: 3, windowMs: DAY }],
  phone: [{ max: 3, windowMs: DAY }],
  client: [{ max: 5, windowMs: HOUR }, { max: 20, windowMs: DAY }],
  global: [{ max: 60, windowMs: DAY }],
}

export function limitsFromEnv(env = process.env) {
  const num = (name, fallback) => {
    const n = Number(env[name])
    return Number.isInteger(n) && n > 0 ? n : fallback
  }
  return {
    email: [{ max: num('PUBLIC_BOOK_MAX_PER_EMAIL_DAY', 3), windowMs: DAY }],
    phone: [{ max: num('PUBLIC_BOOK_MAX_PER_PHONE_DAY', 3), windowMs: DAY }],
    client: [
      { max: num('PUBLIC_BOOK_MAX_PER_CLIENT_HOUR', 5), windowMs: HOUR },
      { max: num('PUBLIC_BOOK_MAX_PER_CLIENT_DAY', 20), windowMs: DAY },
    ],
    global: [{ max: num('PUBLIC_BOOK_MAX_TOTAL_DAY', 60), windowMs: DAY }],
  }
}

// Cloudflare's published edge ranges (cloudflare.com/ips). A request whose
// connecting address is one of these came through the Cloudflare proxy, so
// its CF-Connecting-IP header (set by Cloudflare) holds the real client.
const CLOUDFLARE_RANGES = [
  ['173.245.48.0', 20], ['103.21.244.0', 22], ['103.22.200.0', 22], ['103.31.4.0', 22],
  ['141.101.64.0', 18], ['108.162.192.0', 18], ['190.93.240.0', 20], ['188.114.96.0', 20],
  ['197.234.240.0', 22], ['198.41.128.0', 17], ['162.158.0.0', 15], ['104.16.0.0', 13],
  ['104.24.0.0', 14], ['172.64.0.0', 13], ['131.0.72.0', 22],
]
const CLOUDFLARE_RANGES_V6 = [
  ['2400:cb00::', 32], ['2606:4700::', 32], ['2803:f800::', 32], ['2405:b500::', 32],
  ['2405:8100::', 32], ['2a06:98c0::', 29], ['2c0f:f248::', 32],
]
const cloudflare = new net.BlockList()
for (const [a, p] of CLOUDFLARE_RANGES) cloudflare.addSubnet(a, p, 'ipv4')
for (const [a, p] of CLOUDFLARE_RANGES_V6) cloudflare.addSubnet(a, p, 'ipv6')

export function isCloudflareAddress(address) {
  const type = net.isIP(address)
  return type !== 0 && cloudflare.check(address, type === 6 ? 'ipv6' : 'ipv4')
}

/** Client address for rate limiting, or '' when it cannot be trusted.
 *
 * The connecting address is the rightmost X-Forwarded-For entry: Cloud Run's
 * front end appends it there, while entries to its left can be sent by the
 * client itself. Then:
 * - header set (CLIENT_IP_HEADER): a trusted proxy's header is used as is.
 * - the connecting address is a Cloudflare edge: CF-Connecting-IP is used.
 *   Without that header the address is a shared proxy, so '' is returned and
 *   the per-address limit is skipped (the other limits still apply).
 * - otherwise the connecting address itself is the client.
 */
export function clientAddress(req, header = '') {
  const get = name => String(req.get?.(name) || '').trim()
  if (header) {
    const value = get(header)
    if (value) return value
  }
  const forwarded = get('x-forwarded-for').split(',').map(s => s.trim()).filter(Boolean)
  const connecting = forwarded.at(-1) || req.socket?.remoteAddress || ''
  if (isCloudflareAddress(connecting)) {
    const cf = get('cf-connecting-ip')
    return net.isIP(cf) ? cf : ''
  }
  return connecting
}

/** Which source clientAddress used, for a one-line log (never the address). */
export function clientAddressSource(req, header = '') {
  const get = name => String(req.get?.(name) || '').trim()
  if (header && get(header)) return 'configured-header'
  const connecting = get('x-forwarded-for').split(',').map(s => s.trim()).filter(Boolean).at(-1) || ''
  if (isCloudflareAddress(connecting)) return net.isIP(get('cf-connecting-ip')) ? 'cloudflare' : 'cloudflare-without-header'
  return connecting ? 'forwarded-for' : 'socket'
}

export function isHoneypotFilled(body) {
  return typeof body?.website === 'string' && body.website.trim() !== ''
}

const hash = value => crypto.createHash('sha256').update(value).digest('hex')

export function makePublicBookingGuard({ db, limits = DEFAULT_LIMITS, clock = () => Date.now() }) {
  const collection = db.collection('publicBookingLimits')

  /** Counts one booking attempt. Resolves { ok: true } when every counter is
   * under its limit (and increments them all), or { ok: false, scope } without
   * incrementing anything when any counter is full.
   */
  async function check({ email, phone, client }) {
    const subjects = [
      ['email', String(email || '').trim().toLowerCase()],
      ['phone', String(phone || '')],
      ['client', String(client || '')],
      ['global', 'all'],
    ].filter(([, value]) => value)

    const now = clock()
    const counters = []
    for (const [scope, value] of subjects) {
      for (const { max, windowMs } of limits[scope] || []) {
        const windowStart = now - (now % windowMs)
        const id = hash(`${scope}:${windowMs}:${windowStart}:${value}`)
        counters.push({ scope, max, windowMs, windowStart, ref: collection.doc(id) })
      }
    }

    return db.runTransaction(async tx => {
      const snaps = await Promise.all(counters.map(c => tx.get(c.ref)))
      const counts = snaps.map(s => (s.exists ? Number(s.data().count) || 0 : 0))
      const full = counters.findIndex((c, i) => counts[i] >= c.max)
      if (full !== -1) return { ok: false, scope: counters[full].scope }
      counters.forEach((c, i) => {
        tx.set(c.ref, {
          scope: c.scope,
          count: counts[i] + 1,
          windowStart: c.windowStart,
          // For an optional Firestore TTL policy on this field.
          expiresAt: new Date(c.windowStart + c.windowMs + DAY),
        })
      })
      return { ok: true }
    })
  }

  return { check }
}
