/**
 * RateLimitBucket(실제 PG) — 근거(원본 시험): work-library bf38b8d tests/integration/rate-limit.test.ts → node:test(OTP 정리 제외).
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PrismaClient } from '@prisma/client'
import { cleanupStaleRows, consumeRateLimit, incrementBucket, peekBucket } from '../../src/lib/rate-limit'
import { TEST_DB_URL, getTestPrisma, prepareTestDb, skipReason, truncateAll } from './db'

/** 모두 끝난 뒤 하나라도 실패면 첫 실패를 던진다(실패 판정은 그대로, 남은 호출이 다음 시험으로 새지 않게). */
function settledOrThrow<T>(rs: PromiseSettledResult<T>[]): T[] {
  const bad = rs.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (bad) throw bad.reason
  return rs.map((r) => (r as PromiseFulfilledResult<T>).value)
}

describe('RateLimitBucket (통합)', { skip: skipReason }, () => {
  const prisma = () => getTestPrisma()
  before(() => prepareTestDb())
  beforeEach(async () => truncateAll(prisma()))
  after(async () => prisma().$disconnect())

  it('동시 60건 — 최종 카운트 = 호출 수, 허용은 정확히 limit건, count는 1..N 순열', async () => {
    const N = 60
    const limit = 17
    const now = new Date('2026-10-06T10:15:00.000Z')
    // allSettled: 하나가 실패해도 나머지가 끝난 뒤 판정한다(Promise.all은 먼저 거부되어, 남은 호출이 다음 시험의 TRUNCATE 뒤에 행을 만들 수 있었다 — 4차 리뷰 2)
    const results = settledOrThrow(await Promise.allSettled(Array.from({ length: N }, () => consumeRateLimit(prisma(), 'k:ip:1.2.3.4', { limit, windowSec: 3600, now }))))
    assert.equal(results.filter((r) => r.allowed).length, limit)
    assert.deepEqual(results.map((r) => r.count).sort((a, b) => a - b), Array.from({ length: N }, (_, i) => i + 1))
    const rows = await prisma().rateLimitBucket.findMany({ where: { key: 'k:ip:1.2.3.4' } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].count, N)
  })

  it('첫 호출이 동시에 몰려도 P2002 없이 행 1개', async () => {
    const now = new Date('2026-10-06T10:15:00.000Z')
    const counts = settledOrThrow(await Promise.allSettled(Array.from({ length: 30 }, () => incrementBucket(prisma(), 'first', 86400, now))))
    assert.equal(new Set(counts).size, 30)
    assert.equal(await prisma().rateLimitBucket.count(), 1)
  })

  it('증가는 단일 UPDATE ... RETURNING 문(이후 재 SELECT 없음)', async () => {
    const logged = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } }, log: [{ emit: 'event', level: 'query' }] })
    const queries: string[] = []
    logged.$on('query', (e) => queries.push(e.query))
    try {
      await incrementBucket(logged, 'q:test', 60, new Date('2026-10-06T10:15:00.000Z'))
      const updates = queries.filter((q) => /UPDATE\s+"public"\."rate_limit_buckets"/i.test(q))
      assert.equal(updates.length, 1)
      assert.match(updates[0], /RETURNING/i)
      const idx = queries.indexOf(updates[0])
      assert.equal(queries.slice(idx + 1).filter((q) => /SELECT[\s\S]*rate_limit_buckets/i.test(q)).length, 0)
    } finally {
      await logged.$disconnect()
    }
  })

  it('창 경계: 다음 창은 0부터, peek는 증가시키지 않는다', async () => {
    const t1 = new Date('2026-10-06T10:59:59.000Z')
    const t2 = new Date('2026-10-06T11:00:01.000Z')
    for (let i = 0; i < 3; i++) await incrementBucket(prisma(), 'k', 3600, t1)
    assert.equal(await peekBucket(prisma(), 'k', 3600, t1), 3)
    assert.equal(await peekBucket(prisma(), 'k', 3600, t1), 3)
    assert.equal(await peekBucket(prisma(), 'k', 3600, t2), 0)
    assert.equal((await consumeRateLimit(prisma(), 'k', { limit: 1, windowSec: 3600, now: t2 })).allowed, true)
    assert.equal((await consumeRateLimit(prisma(), 'k', { limit: 1, windowSec: 3600, now: t2 })).allowed, false)
  })

  it('정리: 2일 지난 버킷만 삭제', async () => {
    const now = new Date('2026-10-06T00:00:00.000Z')
    await prisma().rateLimitBucket.createMany({
      data: [
        { key: 'old', windowStart: new Date('2026-10-03T00:00:00.000Z'), count: 1 },
        { key: 'new', windowStart: new Date('2026-10-05T12:00:00.000Z'), count: 1 },
      ],
    })
    await cleanupStaleRows(prisma(), now)
    assert.deepEqual((await prisma().rateLimitBucket.findMany()).map((r) => r.key), ['new'])
  })
})
