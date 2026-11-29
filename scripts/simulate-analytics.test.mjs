import { test } from 'node:test'
import assert from 'node:assert/strict'
import { plan, random, newVisitor, session, ORIGIN } from './simulate-analytics.mjs'

const now = Date.UTC(2026, 10, 29, 20, 0, 0)
const appEvents = new Set(['page_view', 'login', 'demo_start', 'sign_up', 'email_verified', 'company_create', 'marketplace_connect_start',
  'marketplace_connected', 'marketplace_connect_failed', 'account_disconnect', 'filter_change'])
const allEvents = result => result.sessions.flatMap(item => item.batches.flatMap(batch => batch.events))

test('marks every simulated event and respects Measurement Protocol limits', () => {
  const result = plan({ newVisitors: 40, returningVisitors: 0, days: 3, seed: 7, now, pool: [] })
  assert.ok(result.sessions.length > 30)
  for (const item of result.sessions) for (const batch of item.batches) {
    assert.ok(batch.events.length <= 25)
    assert.match(batch.client_id, /^\d+\.\d+$/)
    assert.equal(batch.user_location.country_id, 'BR')
    for (const event of batch.events) {
      assert.ok(appEvents.has(event.name), `evento inesperado ${event.name}`)
      assert.equal(event.params.data_origin, 'simulacao')
      assert.match(event.params.session_id, /^\d+$/)
      assert.ok(event.params.engagement_time_msec > 0)
      assert.ok(Object.keys(event.params).length <= 25)
      for (const value of Object.values(event.params)) assert.ok(String(value).length <= 100)
      // Measurement Protocol accepts at most 72 hours of backdating and nothing in the future.
      assert.ok(event.timestamp_micros / 1000 <= now && event.timestamp_micros / 1000 > now - 72 * 3600_000)
      if (event.name === 'page_view') assert.ok(event.params.page_location.startsWith(`${ORIGIN}/`))
    }
  }
})

test('produces a believable funnel instead of every visitor converting', () => {
  const counts = {}
  for (const event of allEvents(plan({ newVisitors: 400, returningVisitors: 0, days: 1, seed: 11, now, pool: [] }))) counts[event.name] = (counts[event.name] ?? 0) + 1
  assert.ok(counts.sign_up > counts.email_verified && counts.email_verified > counts.company_create)
  assert.ok(counts.marketplace_connect_start > counts.marketplace_connected)
  assert.ok(counts.marketplace_connect_failed > 0 && counts.demo_start > 0 && counts.filter_change > 0)
})

test('is reproducible with the same seed and brings registered visitors back', () => {
  const first = plan({ newVisitors: 20, returningVisitors: 0, days: 1, seed: 3, now, pool: [] })
  const again = plan({ newVisitors: 20, returningVisitors: 0, days: 1, seed: 3, now, pool: [] })
  assert.deepEqual(allEvents(first), allEvents(again))
  const registered = first.created.filter(visitor => visitor.registered)
  assert.ok(registered.length > 0)
  const later = plan({ newVisitors: 0, returningVisitors: 5, days: 1, seed: 4, now: now + 86400_000, pool: first.created })
  assert.ok(later.sessions.length > 0)
  for (const item of later.sessions) assert.ok(registered.some(visitor => visitor.clientId === item.visitor.clientId))
  assert.ok(!allEvents(later).some(event => event.name === 'sign_up'))
})

test('returning visitors without a company go through onboarding before the dashboard', () => {
  const rng = random(5)
  const visitor = { ...newVisitor(rng, now), registered: true, hasCompany: false }
  const steps = session(rng, visitor, true)
  const onboarding = steps.findIndex(step => step.screen === 'onboarding')
  assert.ok(onboarding >= 0)
  const overview = steps.findIndex(step => step.screen === 'overview')
  if (overview >= 0) assert.ok(onboarding < overview)
})
