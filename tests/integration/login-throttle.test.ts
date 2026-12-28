/**
 * 로그인 실패 한도·계정 연결 — 실제 PostgreSQL 통합 시험.
 * 근거(원본 시험): work-library bf38b8d tests/integration/login-throttle.test.ts → node:test(부하 측정 RUN_LOAD 제외).
 * 고정하는 성질
 *  1) 같은 사번 동시 1000건 → 업스트림 호출 정확히 3회(운영 게이트), 게이트를 열어도 3회 이하
 *  3) 서로 다른 사번은 서로를 막지 않는다 / 3c) 사번 잠금 경합은 기다리지 않고 busy
 *  4) 사후 계수·환불 쓰기 실패를 주입해도 전역이 차지 않는다
 *  5) 전역 선검사-사후 계수 경합 초과분 ≤ 업스트림 게이트 동시 수
 *  6) 커넥션을 못 얻으면(P2024) 예외가 아니라 busy
 *  7) 운영 문서의 해제 SQL 키 계산이 앱과 같다
 *  8) resolveKtlUser: 실제 unique 제약에서 동시 첫 로그인 20건 → 계정 1개, 500 없음
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { windowStartOf } from '../../src/lib/rate-limit'
import { ConcurrencyGate } from '../../src/lib/login-gate'
import { LOGIN_GATE_OPTIONS, LOGIN_THROTTLE, attemptLogin, throttleHooks, throttleId, type LoginGates, type Rule } from '../../src/lib/login-throttle'
import { resolveKtlUser, type KtlUserDb } from '../../src/lib/ktl-user'
import { getTestPrisma, pooled, prepareTestDb, skipReason, truncateAll } from './db'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const freshGates = (): LoginGates => ({ db: new ConcurrencyGate(LOGIN_GATE_OPTIONS.db), upstream: new ConcurrencyGate(LOGIN_GATE_OPTIONS.upstream) })
const wideGates = (): LoginGates => ({
  db: new ConcurrencyGate({ concurrency: 10_000, maxQueue: 0, maxWaitMs: 1, maxPerIp: 10_000 }),
  upstream: new ConcurrencyGate({ concurrency: 10_000, maxQueue: 0, maxWaitMs: 1, maxPerIp: 10_000 }),
})
const root = path.resolve(__dirname, '..', '..', '..')

describe('로그인 실패 제한(통합, 실제 PG)', { skip: skipReason }, () => {
  const prisma = () => getTestPrisma()
  before(() => prepareTestDb())
  beforeEach(async () => truncateAll(prisma()))
  after(async () => prisma().$disconnect())
  const idRows = (prefix: string) => prisma().rateLimitBucket.findMany({ where: { key: { startsWith: prefix } }, orderBy: { windowStart: 'asc' } })

  it('1) 같은 사번 동시 1000건 → 업스트림 호출 정확히 3회(운영 게이트), 예외 없음', async () => {
    const db = pooled(5)
    const gates = freshGates()
    try {
      let calls = 0
      const res = await Promise.all(Array.from({ length: 1000 }, () =>
        attemptLogin(db, { scope: 'ktl', id: 'E1000', ip: null }, async () => (calls++, await sleep(20), { outcome: 'rejected' as const, value: null }), { gates })))
      assert.equal(calls, 3)
      assert.equal(res.filter((r) => r.kind === 'done').length, 3)
      assert.equal((await idRows('login-fail:ktl:id:e1000')).reduce((s, r) => s + r.count, 0), 3)
    } finally {
      await db.$disconnect()
    }
  })

  it('1b) 게이트를 열어도(DB 잠금만으로) 같은 사번 동시 1000건 → 호출 3회 이하, 예외 없음', async () => {
    const db = pooled(10)
    try {
      let calls = 0
      await Promise.all(Array.from({ length: 1000 }, () =>
        attemptLogin(db, { scope: 'password', id: 'a@example.com', ip: null }, async () => (calls++, await sleep(20), { outcome: 'rejected' as const, value: null }), { gates: wideGates() })))
      assert.ok(calls >= 1 && calls <= 3, String(calls))
    } finally {
      await db.$disconnect()
    }
  })

  it('3) 서로 다른 사번 동시 30명 → 사번마다 호출 1회, 전역 30', async () => {
    const db = pooled(5)
    try {
      const calls = new Map<string, number>()
      const ids = Array.from({ length: 30 }, (_, i) => `D${i}`)
      const res = await Promise.all(ids.map((id) =>
        attemptLogin(db, { scope: 'ktl', id, ip: null }, async () => (calls.set(id, (calls.get(id) ?? 0) + 1), await sleep(50), { outcome: 'rejected' as const, value: null }), { gates: freshGates() })))
      assert.ok(res.every((r) => r.kind === 'done'))
      assert.ok(ids.every((id) => calls.get(id) === 1))
      assert.equal((await idRows('login-fail:ktl:global'))[0]?.count, 30)
    } finally {
      await db.$disconnect()
    }
  })

  it('3c) 다른 트랜잭션이 그 사번 잠금을 쥐면 기다리지 않고 즉시 busy, 다른 사번은 영향 없음', async () => {
    const holder = pooled(2)
    const db = pooled(5)
    try {
      let locked!: () => void
      const isLocked = new Promise<void>((r) => (locked = r))
      const name = `wbs:login-throttle:ktl:${throttleId(' Held01 ')}`
      const hog = holder.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`
        locked()
        await tx.$executeRaw`SELECT pg_sleep(3)`
      }, { timeout: 10_000 })
      await isLocked
      let called = false
      const t0 = Date.now()
      const r = await attemptLogin(db, { scope: 'ktl', id: 'HELD01', ip: null }, async () => ((called = true), { outcome: 'ok' as const, value: null }), { gates: freshGates() })
      const ms = Date.now() - t0
      assert.equal(r.kind, 'busy')
      assert.equal(called, false)
      assert.ok(ms < 400, String(ms))
      assert.equal((await attemptLogin(db, { scope: 'ktl', id: 'HELD02', ip: null }, async () => ({ outcome: 'ok' as const, value: null }), { gates: freshGates() })).kind, 'done')
      await hog
      assert.equal((await attemptLogin(db, { scope: 'ktl', id: 'held01', ip: null }, async () => ({ outcome: 'ok' as const, value: null }), { gates: freshGates() })).kind, 'done')
    } finally {
      await holder.$disconnect()
      await db.$disconnect()
    }
  })

  it('4) 사후 계수·환불 쓰기 실패를 주입해도 전역·IP가 차지 않는다(과소 계수 쪽으로만)', async () => {
    const orig = { ...throttleHooks }
    const err = console.error
    console.error = () => {}
    try {
      throttleHooks.countWide = async () => { throw Object.assign(new Error('injected'), { code: 'P1001' }) }
      throttleHooks.refund = async () => { throw Object.assign(new Error('injected'), { code: 'P1001' }) }
      const outcomes = ['ok', 'rejected', 'unreachable'] as const
      for (let i = 0; i < 150; i++) {
        const r = await attemptLogin(prisma(), { scope: 'ktl', id: `inj${i}`, ip: '198.51.100.9' }, async () => ({ outcome: outcomes[i % 3], value: null }), { gates: freshGates() })
        assert.equal(r.kind, 'done')
      }
      assert.deepEqual(await idRows('login-fail:ktl:global'), [])
      assert.deepEqual(await idRows('login-fail:ktl:ip:'), [])
    } finally {
      Object.assign(throttleHooks, orig)
      console.error = err
    }
  })

  it('5) 서로 다른 사번 200건 동시(전역 한도 20) → 초과분 ≤ 업스트림 게이트 동시 수(8)', async () => {
    const rule: Rule = { ...LOGIN_THROTTLE.ktl, globalFails: 20, globalWindowSec: 300 }
    const db = pooled(5)
    const gates = freshGates()
    try {
      // 풀 커넥션을 미리 연다(첫 실행의 커넥션 수립 지연으로 DB 게이트 대기 1초를 넘겨 busy가 되는 것을 측정에서 뺀다 — 1회 실측됨)
      await Promise.all(Array.from({ length: 5 }, () => db.$executeRaw`SELECT pg_sleep(0.05)`))
      let calls = 0
      await Promise.all(Array.from({ length: 200 }, (_, i) =>
        attemptLogin(db, { scope: 'ktl', id: `S${i}`, ip: null }, async () => (calls++, await sleep(50), { outcome: 'rejected' as const, value: null }), { rule, gates })))
      assert.ok(calls >= 20 && calls - 20 <= LOGIN_GATE_OPTIONS.upstream.concurrency, String(calls))
    } finally {
      await db.$disconnect()
    }
  })

  it('6) 커넥션을 못 얻으면(pool_timeout=1 → P2024) 예외(500)가 아니라 busy(429)', async () => {
    const db = pooled(1, '&pool_timeout=1')
    try {
      const hog = db.$transaction(async (tx) => { await tx.$executeRaw`SELECT pg_sleep(3)` }, { timeout: 10_000 })
      await sleep(200)
      const r = await attemptLogin(db, { scope: 'ktl', id: 'starved', ip: null }, async () => ({ outcome: 'ok' as const, value: null }), { gates: freshGates() })
      assert.equal(r.kind, 'busy')
      await hog
    } finally {
      await db.$disconnect()
    }
  })

  it('7) 운영 문서의 해제 SQL 식별자 정규화·전역 창 계산이 앱과 같은 키를 만든다', async () => {
    const doc = fs.readFileSync(path.join(root, 'docs/login-throttle-ops.md'), 'utf8')
    const m = /SELECT (left\(lower\(regexp_replace\(normalize\(:'id', NFKC\)[^\n]*?\)\), 128\)) AS tid \\gset/.exec(doc)
    assert.ok(m, '문서에서 tid 계산식을 찾지 못함')
    const expr = m![1].replace(":'id'", '$1::text')
    for (const input of ['20190001', ' AB12 ', '\tab12\n', '\r\n Emp01\t ', 'ＥＭＰ０１', '\u00a0emp01\u3000', ' Hong@Example.COM ', 'x'.repeat(200)]) {
      const [{ tid }] = await prisma().$queryRawUnsafe<{ tid: string }[]>(`SELECT ${expr} AS tid`, input)
      assert.equal(tid, throttleId(input), JSON.stringify(input))
    }
    const w = /window_start = (to_timestamp\(floor\(extract\(epoch FROM now\(\)\) \/ 300\) \* 300\) AT TIME ZONE 'UTC')/.exec(doc)
    assert.ok(w)
    const [{ ws, now }] = await prisma().$queryRawUnsafe<{ ws: Date; now: Date }[]>(`SELECT (${w![1]})::timestamp(3) AS ws, now() AS now`)
    assert.equal(new Date(ws).getTime(), windowStartOf(new Date(now), 300).getTime())
    await attemptLogin(prisma(), { scope: 'ktl', id: 'doc-check', ip: null }, async () => ({ outcome: 'rejected' as const, value: null }), { gates: freshGates() })
    const [{ n }] = await prisma().$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM public.rate_limit_buckets WHERE key = 'login-fail:ktl:global' AND window_start = ${w![1]}`)
    assert.equal(Number(n), 1)
  })

  it('8) resolveKtlUser(실제 unique 제약): 같은 사번 동시 첫 로그인 20건·변형 입력 → 계정 1개, 예외 없음', async () => {
    const p = prisma()
    const SEL = { id: true, isActive: true, employeeNo: true } as const
    const db: KtlUserDb = {
      user: {
        findUnique: (a) => p.user.findUnique({ where: a.where, select: SEL }),
        update: (a) => p.user.update({ where: a.where, data: a.data, select: SEL }),
        create: (a) => p.user.create({ data: a.data, select: SEL }),
      },
    }
    const res = await Promise.all(['Race01', 'race01', ' RACE01 ', 'ｒａｃｅ０１'].flatMap((v) => Array.from({ length: 5 }, () => resolveKtlUser(db, v))))
    assert.ok(res.every((r) => r.kind === 'session'), JSON.stringify(res.filter((r) => r.kind !== 'session')))
    assert.equal(new Set(res.map((r) => (r as { userId: string }).userId)).size, 1)
    const rows = await p.user.findMany({ where: { OR: [{ employeeNo: 'race01' }, { email: 'race01@ktl.re.kr' }] } })
    assert.equal(rows.length, 1)
    assert.deepEqual({ email: rows[0].email, name: rows[0].name, passwordHash: rows[0].passwordHash, systemRole: rows[0].systemRole, isActive: rows[0].isActive },
      { email: 'race01@ktl.re.kr', name: 'race01', passwordHash: null, systemRole: 'USER', isActive: true })
    // 기존 이메일 계정 동시 연결
    await p.user.create({ data: { email: 'link01@ktl.re.kr', name: '기존', passwordHash: 'x' } })
    const linked = await Promise.all(Array.from({ length: 10 }, () => resolveKtlUser(db, 'LINK01')))
    assert.ok(linked.every((r) => r.kind === 'session'))
    assert.equal(await p.user.count({ where: { OR: [{ employeeNo: 'link01' }, { email: 'link01@ktl.re.kr' }] } }), 1)
  })
})
