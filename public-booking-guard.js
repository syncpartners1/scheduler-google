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

/** Client address for rate limiting.
 * header: name of a header set by a trusted proxy in front of the service
 * (for example cf-connecting-ip). When unset, the rightmost X-Forwarded-For
 * entry is used: Cloud Run's front end appends the connecting address there,
 * while entries to its left can be sent by the client itself.
 */
export function clientAddress(req, header = '') {
  if (header) {
    const value = String(req.get?.(header) || '').trim()
    if (value) return value
  }
  const forwarded = String(req.get?.('x-forwarded-for') || '')
    .split(',').map(s => s.trim()).filter(Boolean)
  return forwarded.at(-1) || req.socket?.remoteAddress || 'unknown'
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
