import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { makePublicBookingGuard, limitsFromEnv, clientAddress, isHoneypotFilled, isCloudflareAddress, clientAddressSource, DEFAULT_LIMITS } from './public-booking-guard.js'

function fakeDb() {
  const rows = new Map()
  const ref = id => ({ id })
  const db = {
    collection: () => ({ doc: ref }),
    runTransaction: async fn => {
      const writes = []
      const result = await fn({
        get: async r => ({ exists: rows.has(r.id), data: () => structuredClone(rows.get(r.id)) }),
        set: (r, v) => writes.push([r.id, structuredClone(v)]),
      })
      for (const [id, v] of writes) rows.set(id, v)
      return result
    },
  }
  return { db, rows }
}

const HOUR = 3600000
const person = { email: 'Lead@Example.test', phone: '+972501234567', client: '203.0.113.7' }

test('allows bookings under every limit', async () => {
  const { db } = fakeDb()
  const guard = makePublicBookingGuard({ db, clock: () => 10 * HOUR })
  assert.deepEqual(await guard.check(person), { ok: true })
})

test('blocks the fourth booking for the same email in a day, case-insensitive', async () => {
  const { db } = fakeDb()
  const guard = makePublicBookingGuard({ db, clock: () => 10 * HOUR })
  for (let i = 0; i < 3; i++) {
    assert.equal((await guard.check({ ...person, phone: `+97250000000${i}`, client: `198.51.100.${i}` })).ok, true)
  }
  const res = await guard.check({ ...person, email: 'lead@example.test', phone: '+972509999999', client: '198.51.100.9' })
  assert.deepEqual(res, { ok: false, scope: 'email' })
})

test('blocks the same phone with different emails', async () => {
  const { db } = fakeDb()
  const guard = makePublicBookingGuard({ db, clock: () => 10 * HOUR })
  for (let i = 0; i < 3; i++) await guard.check({ ...person, email: `a${i}@example.test`, client: `198.51.100.${i}` })
  assert.deepEqual(await guard.check({ ...person, email: 'z@example.test', client: '198.51.100.50' }), { ok: false, scope: 'phone' })
})

test('blocks a client address after 5 bookings in an hour, and allows again in the next hour', async () => {
  const { db } = fakeDb()
  let now = 10 * HOUR
  const guard = makePublicBookingGuard({ db, clock: () => now })
  for (let i = 0; i < 5; i++) await guard.check({ email: `c${i}@example.test`, phone: `+97252000000${i}`, client: '203.0.113.7' })
  assert.deepEqual(await guard.check({ email: 'x@example.test', phone: '+972521111111', client: '203.0.113.7' }), { ok: false, scope: 'client' })
  now += HOUR
  assert.equal((await guard.check({ email: 'y@example.test', phone: '+972522222222', client: '203.0.113.7' })).ok, true)
})

test('a rejected attempt does not increment any counter', async () => {
  const { db, rows } = fakeDb()
  const limits = { ...DEFAULT_LIMITS, email: [{ max: 1, windowMs: 24 * HOUR }] }
  const guard = makePublicBookingGuard({ db, limits, clock: () => 10 * HOUR })
  await guard.check(person)
  const before = JSON.stringify([...rows.entries()])
  assert.equal((await guard.check({ ...person, client: '198.51.100.1' })).ok, false)
  assert.equal(JSON.stringify([...rows.entries()]), before)
})

test('global daily cap stops everyone', async () => {
  const { db } = fakeDb()
  const limits = { ...DEFAULT_LIMITS, global: [{ max: 2, windowMs: 24 * HOUR }] }
  const guard = makePublicBookingGuard({ db, limits, clock: () => 10 * HOUR })
  await guard.check({ email: 'a@x.test', phone: '+972501', client: '1' })
  await guard.check({ email: 'b@x.test', phone: '+972502', client: '2' })
  assert.deepEqual(await guard.check({ email: 'c@x.test', phone: '+972503', client: '3' }), { ok: false, scope: 'global' })
})

test('stores only hashed keys, never the email, phone or address', async () => {
  const { db, rows } = fakeDb()
  await makePublicBookingGuard({ db, clock: () => 10 * HOUR }).check(person)
  const dump = JSON.stringify([...rows.entries()])
  for (const secret of ['example.test', '0501234567', '203.0.113.7']) assert.ok(!dump.includes(secret))
  for (const id of rows.keys()) assert.match(id, /^[a-f0-9]{64}$/)
})

test('limits can be overridden by env, invalid values fall back to defaults', () => {
  const l = limitsFromEnv({ PUBLIC_BOOK_MAX_PER_EMAIL_DAY: '5', PUBLIC_BOOK_MAX_TOTAL_DAY: 'abc' })
  assert.equal(l.email[0].max, 5)
  assert.equal(l.global[0].max, 60)
})

test('client address: rightmost X-Forwarded-For entry, or a configured header', () => {
  const req = h => ({ get: name => h[name.toLowerCase()] })
  assert.equal(clientAddress(req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' })), '203.0.113.7')
  assert.equal(clientAddress(req({ 'x-forwarded-for': '6.6.6.6, 1.1.1.1', 'x-real-client': '203.0.113.9' }), 'x-real-client'), '203.0.113.9')
  assert.equal(clientAddress({ get: () => undefined, socket: { remoteAddress: '::1' } }), '::1')
})

test('client address behind Cloudflare uses CF-Connecting-IP, and a spoofed one is ignored', () => {
  const req = h => ({ get: name => h[name.toLowerCase()] })
  // Came through a Cloudflare edge: trust Cloudflare's header.
  assert.equal(clientAddress(req({ 'x-forwarded-for': '203.0.113.7, 172.70.1.2', 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7')
  assert.equal(clientAddress(req({ 'x-forwarded-for': '2606:4700:10::1', 'cf-connecting-ip': '2001:db8::5' })), '2001:db8::5')
  // Direct request with a forged CF header: the header is ignored.
  assert.equal(clientAddress(req({ 'x-forwarded-for': '198.51.100.4', 'cf-connecting-ip': '10.0.0.1' })), '198.51.100.4')
  // Cloudflare edge without a usable header: no per-address key (shared proxy).
  assert.equal(clientAddress(req({ 'x-forwarded-for': '104.16.0.9' })), '')
})

test('client address source names the path, not the address', () => {
  const req = h => ({ get: name => h[name.toLowerCase()] })
  assert.equal(clientAddressSource(req({ 'x-forwarded-for': '172.70.1.2', 'cf-connecting-ip': '203.0.113.7' })), 'cloudflare')
  assert.equal(clientAddressSource(req({ 'x-forwarded-for': '172.70.1.2' })), 'cloudflare-without-header')
  assert.equal(clientAddressSource(req({ 'x-forwarded-for': '198.51.100.4' })), 'forwarded-for')
})

test('Cloudflare range check', () => {
  assert.equal(isCloudflareAddress('172.64.1.1'), true)
  assert.equal(isCloudflareAddress('162.159.200.1'), true)
  assert.equal(isCloudflareAddress('8.8.8.8'), false)
  assert.equal(isCloudflareAddress('not-an-ip'), false)
})

test('empty client address skips only the per-address limit', async () => {
  const { db } = fakeDb()
  const guard = makePublicBookingGuard({ db, clock: () => 10 * HOUR })
  for (let i = 0; i < 6; i++) {
    assert.equal((await guard.check({ email: `n${i}@example.test`, phone: `+97253000000${i}`, client: '' })).ok, true)
  }
})

test('honeypot is filled only by a non-empty website value', () => {
  assert.equal(isHoneypotFilled({}), false)
  assert.equal(isHoneypotFilled({ website: '  ' }), false)
  assert.equal(isHoneypotFilled({ website: 'http://spam.test' }), true)
})

test('public booking route checks honeypot and limits before the calendar request', () => {
  const src = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8')
  const route = src.slice(src.indexOf("app.post('/api/public/book'"))
  const guardAt = route.indexOf('publicBookingGuard.check')
  const honeypotAt = route.indexOf('isHoneypotFilled(req.body)')
  const prepareAt = route.indexOf('bookingOutbox.prepare')
  const gasAt = route.indexOf("action: 'createEvent'")
  assert.ok(honeypotAt > 0 && guardAt > honeypotAt && prepareAt > guardAt && gasAt > prepareAt)
  assert.match(route.slice(guardAt, prepareAt), /status\(429\)[\s\S]*ERR_RATE_LIMIT/)
})
