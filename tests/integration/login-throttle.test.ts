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
 *  9) resolveKtlUser: ADMIN·ADMIN_EMAIL 계정에는 연결·로그인하지 않음(3차 결정 7)
 * 10~12) 한 사람이 전원을 막을 수 없음(3차 결정 1·2·4): 사설 소켓에서 서로 다른 사번·이메일로 30회·101회 실패해도
 *        다른 사번의 올바른 자격 증명은 성공. 공인 소켓에서는 기존대로 IP(30)·전역(100) 차단(대조)
 */
import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { windowStartOf } from '../../src/lib/rate-limit'
import { ConcurrencyGate } from '../../src/lib/login-gate'
import { LOGIN_GATE_OPTIONS, LOGIN_THROTTLE, attemptLogin, throttleHooks, throttleId, type LoginGates, type Rule } from '../../src/lib/login-throttle'
import { resolveKtlUser, type KtlUserDb } from '../../src/lib/ktl-user'
import { getTestPrisma, pooled, prepareTestDb, skipReason, truncateAll } from './db'
import { handleKtlLogin, handleKtlOtp, handlePasswordLogin, type AuthDeps, type AuthRequest } from '../../src/lib/auth-handlers'
import { PENDING_COOKIE, signPendingToken } from '../../src/lib/ktl-pending'
import { SESSION_COOKIE_NAME } from '../../src/lib/session'
import { PEER_ADDR_HEADER } from '../../src/lib/client-ip'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const freshGates = (): LoginGates => ({ db: new ConcurrencyGate(LOGIN_GATE_OPTIONS.db), upstream: new ConcurrencyGate(LOGIN_GATE_OPTIONS.upstream) })
/**
 * 운영과 같은 동시 수·대기열·IP당 자리, 대기 한도만 넉넉히(60초). 시험 대상이 '대기 한도 초과 → busy'가 아닌 시험용 —
 * 부하로 DB가 느려져 대기가 1초(운영 DB 게이트)를 넘으면 시험 대상과 무관한 busy가 섞이기 때문(4차 리뷰 2, PG CPU 제한으로 재현).
 * 대기 한도 자체는 3c·6과 단위 시험(login-gate)이 운영값으로 확인한다.
 */
const patientGates = (): LoginGates => ({
  db: new ConcurrencyGate({ ...LOGIN_GATE_OPTIONS.db, maxWaitMs: 60_000 }),
  upstream: new ConcurrencyGate({ ...LOGIN_GATE_OPTIONS.upstream, maxWaitMs: 60_000 }),
})
/** 예약 트랜잭션 대기·시간 한도(운영 500ms/2000ms)를 넉넉히 — 위와 같은 이유. 3c·6은 운영값으로 되돌려 쓴다. */
const PATIENT_TX = { maxWait: 30_000, timeout: 60_000 }
const PROD_TX = { ...throttleHooks.txOptions }
/** 풀 커넥션을 미리 연다(커넥션 수립 지연을 측정에서 뺀다). */
const warm = (db: { $executeRaw: (q: TemplateStringsArray) => Promise<number> }, n: number) => Promise.all(Array.from({ length: n }, () => db.$executeRaw`SELECT pg_sleep(0.05)`))
const wideGates = (): LoginGates => ({
  db: new ConcurrencyGate({ concurrency: 10_000, maxQueue: 0, maxWaitMs: 1, maxPerIp: 10_000 }),
  upstream: new ConcurrencyGate({ concurrency: 10_000, maxQueue: 0, maxWaitMs: 1, maxPerIp: 10_000 }),
})
const root = path.resolve(__dirname, '..', '..', '..')

describe('로그인 실패 제한(통합, 실제 PG)', { skip: skipReason }, () => {
  const prisma = () => getTestPrisma()
  // 10)~12)는 성공 시 세션 쿠키를 서명한다 — 시험마다 새로 만든 임의 키(비밀값 아님), 끝나면 원래대로
  const savedAuthSecret = process.env.AUTH_SECRET
  before(() => { process.env.AUTH_SECRET = randomBytes(32).toString('base64') })
  after(() => { if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = savedAuthSecret })
  before(() => prepareTestDb())
  beforeEach(async () => {
    throttleHooks.txOptions = { ...PATIENT_TX }
    await truncateAll(prisma())
  })
  after(async () => {
    throttleHooks.txOptions = { ...PROD_TX }
    await prisma().$disconnect()
  })
  const idRows = (prefix: string) => prisma().rateLimitBucket.findMany({ where: { key: { startsWith: prefix } }, orderBy: { windowStart: 'asc' } })

  it('1) 같은 사번 동시 1000건 → 업스트림 호출 정확히 3회(운영 동시 수·대기열 게이트), 예외 없음', async () => {
    const db = pooled(5)
    const gates = patientGates()
    try {
      await warm(db, 5)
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
      await warm(db, 10)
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
      await warm(db, 5)
      const calls = new Map<string, number>()
      const ids = Array.from({ length: 30 }, (_, i) => `D${i}`)
      const res = await Promise.all(ids.map((id) =>
        attemptLogin(db, { scope: 'ktl', id, ip: null }, async () => (calls.set(id, (calls.get(id) ?? 0) + 1), await sleep(50), { outcome: 'rejected' as const, value: null }), { gates: patientGates() })))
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
    throttleHooks.txOptions = { ...PROD_TX } // 대기 없이 즉시 busy인지 보는 시험 — 운영값
    try {
      await warm(db, 5)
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
        const r = await attemptLogin(prisma(), { scope: 'ktl', id: `inj${i}`, ip: '198.51.100.9' }, async () => ({ outcome: outcomes[i % 3], value: null }), { gates: patientGates() })
        assert.equal(r.kind, 'done')
      }
      assert.deepEqual(await idRows('login-fail:ktl:global'), [])
      assert.deepEqual(await idRows('login-fail:ktl:ip:'), [])
    } finally {
      Object.assign(throttleHooks, orig)
      console.error = err
    }
  })

  it('5) 서로 다른 사번·서로 다른 공인 IP 200건 동시(전역 한도 20) → 초과분 ≤ 업스트림 게이트 동시 수(8)', async () => {
    const rule: Rule = { ...LOGIN_THROTTLE.ktl, globalFails: 20, globalWindowSec: 300 }
    const db = pooled(5)
    const gates = patientGates()
    try {
      // 풀 커넥션을 미리 연다(첫 실행의 커넥션 수립 지연으로 DB 게이트 대기 1초를 넘겨 busy가 되는 것을 측정에서 뺀다 — 1회 실측됨)
      await Promise.all(Array.from({ length: 5 }, () => db.$executeRaw`SELECT pg_sleep(0.05)`))
      let calls = 0
      await Promise.all(Array.from({ length: 200 }, (_, i) =>
        // 전역 차단은 공인 주소에만 걸리므로(사설·모름은 관측만, 3차 결정) 서로 다른 공인 주소로 보낸다
        attemptLogin(db, { scope: 'ktl', id: `S${i}`, ip: `203.0.113.${i}` }, async () => (calls++, await sleep(50), { outcome: 'rejected' as const, value: null }), { rule, gates })))
      assert.ok(calls >= 20 && calls - 20 <= LOGIN_GATE_OPTIONS.upstream.concurrency, String(calls))
    } finally {
      await db.$disconnect()
    }
  })

  it('6) 커넥션을 못 얻으면(pool_timeout=1 → P2024) 예외(500)가 아니라 busy(429)', async () => {
    const db = pooled(1, '&pool_timeout=1')
    throttleHooks.txOptions = { ...PROD_TX } // 커넥션 대기 초과 → busy를 보는 시험 — 운영값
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
    // 문서의 전역 키('login-fail:ktl:global')는 공인 주소 실패만 센다(사설·모름은 ':global-observe')
    await attemptLogin(prisma(), { scope: 'ktl', id: 'doc-check', ip: '198.51.100.99' }, async () => ({ outcome: 'rejected' as const, value: null }), { gates: patientGates() })
    const [{ n }] = await prisma().$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM public.rate_limit_buckets WHERE key = 'login-fail:ktl:global' AND window_start = ${w![1]}`)
    assert.equal(Number(n), 1)
  })

  it('8) resolveKtlUser(실제 unique 제약): 같은 사번 동시 첫 로그인 20건·변형 입력 → 계정 1개, 예외 없음', async () => {
    const p = prisma()
    const SEL = { id: true, isActive: true, employeeNo: true, email: true, systemRole: true } as const
    const db: KtlUserDb = {
      user: {
        findUnique: (a) => p.user.findUnique({ where: a.where, select: SEL }),
        updateMany: (a) => p.user.updateMany({ where: a.where, data: a.data }),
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

  it('9) resolveKtlUser(실제 DB): ADMIN 계정(사번·이메일 어느 경로든)·ADMIN_EMAIL 계정은 비활성과 같은 거부, employeeNo를 채우지 않음', async () => {
    const p = prisma()
    const SEL = { id: true, isActive: true, employeeNo: true, email: true, systemRole: true } as const
    const db: KtlUserDb = {
      user: {
        findUnique: (a) => p.user.findUnique({ where: a.where, select: SEL }),
        updateMany: (a) => p.user.updateMany({ where: a.where, data: a.data }),
        create: (a) => p.user.create({ data: a.data, select: SEL }),
      },
    }
    await p.user.create({ data: { email: 'adm01@ktl.re.kr', name: '관리자1', passwordHash: 'x', systemRole: 'ADMIN' } })
    await p.user.create({ data: { email: 'boss@example.com', name: '관리자2', passwordHash: 'x', systemRole: 'ADMIN', employeeNo: 'adm02' } })
    await p.user.create({ data: { email: 'adm03@ktl.re.kr', name: '예외 주소', passwordHash: 'x' } })
    for (const [id, opts] of [['ADM01', {}], ['adm02', {}], ['adm03', { adminEmail: 'ADM03@ktl.re.kr' }]] as const) {
      const r = await resolveKtlUser(db, id, opts)
      assert.equal(r.kind, 'disabled', id)
    }
    assert.equal((await p.user.findUnique({ where: { email: 'adm01@ktl.re.kr' } }))!.employeeNo, null)
    assert.equal((await p.user.findUnique({ where: { email: 'adm03@ktl.re.kr' } }))!.employeeNo, null)
    assert.equal(await p.user.count(), 3) // 새 계정도 만들지 않는다
  })

  // ── 10~12: 라우트 처리 본문(auth-handlers)을 실제 PG 버킷으로 — 그룹웨어·비밀번호 검증은 가짜(실제 그룹웨어 호출 없음) ──
  const ORIGIN = 'http://wbs.test.invalid:30508'
  it('9b) 4차 결정 b: 조회와 연결 사이에 ADMIN 승격(직접 SQL)을 끼워 넣으면 연결되지 않고 OTP 단계에서 세션도 발급되지 않는다(이메일·사번 두 경로)', async () => {
    const p = prisma()
    const SEL = { id: true, isActive: true, employeeNo: true, email: true, systemRole: true } as const
    // 조회 직후 다른 트랜잭션이 그 계정을 ADMIN으로 승격하는 경쟁을 재현(첫 조회 결과를 돌려준 뒤 SQL로 승격)
    let promoteAfterLookup: string | null = null
    const db: KtlUserDb = {
      user: {
        findUnique: async (a) => {
          const row = await p.user.findUnique({ where: a.where, select: SEL })
          if (row && promoteAfterLookup && row.email === promoteAfterLookup) {
            await p.$executeRaw`UPDATE "User" SET "systemRole" = 'ADMIN' WHERE email = ${promoteAfterLookup}`
            promoteAfterLookup = null
          }
          return row
        },
        updateMany: (a) => p.user.updateMany({ where: a.where, data: a.data }),
        create: (a) => p.user.create({ data: a.data, select: SEL }),
      },
    }
    const otp = async (loginId: string) => {
      const token = await signPendingToken(loginId)
      const r: AuthRequest = {
        headers: new Headers({ 'content-type': 'application/json', origin: ORIGIN, host: 'wbs.test.invalid:30508', [PEER_ADDR_HEADER]: '10.244.3.9' }),
        cookie: (name) => (name === PENDING_COOKIE ? token : undefined),
        json: async () => ({ loginId, otp: '123456' }),
      }
      return handleKtlOtp(r, { db: p, env: ENV, hookInstalled: true, gates: patientGates(), verifyOtp: async () => ({ ok: true }), resolveUser: (id) => resolveKtlUser(db, id) })
    }
    // ① 이메일 경로: 사번@ktl.re.kr USER 계정을 찾은 직후 승격
    await p.user.create({ data: { email: 'race-a1@ktl.re.kr', name: '경쟁1', passwordHash: 'x' } })
    promoteAfterLookup = 'race-a1@ktl.re.kr'
    const r1 = await otp('race-a1')
    assert.equal(r1.status, 403)
    assert.equal(r1.cookies.some((c) => c.name === SESSION_COOKIE_NAME && c.value), false)
    const row1 = await p.user.findUnique({ where: { email: 'race-a1@ktl.re.kr' } })
    assert.deepEqual({ employeeNo: row1!.employeeNo, systemRole: row1!.systemRole }, { employeeNo: null, systemRole: 'ADMIN' })
    // ② 사번 경로: 이미 연결된 USER 계정을 사번으로 찾은 직후 승격
    await p.user.create({ data: { email: 'race-b1@example.com', name: '경쟁2', passwordHash: null, employeeNo: 'race-b1' } })
    promoteAfterLookup = 'race-b1@example.com'
    const r2 = await otp('race-b1')
    assert.equal(r2.status, 403)
    assert.equal(r2.cookies.some((c) => c.name === SESSION_COOKIE_NAME && c.value), false)
    // 대조: 경쟁이 없으면 같은 흐름으로 세션 발급
    await p.user.create({ data: { email: 'race-c1@ktl.re.kr', name: '정상', passwordHash: 'x' } })
    const r3 = await otp('race-c1')
    assert.equal(r3.status, 200)
    assert.equal(r3.cookies.some((c) => c.name === SESSION_COOKIE_NAME && c.value), true)
    assert.equal((await p.user.findUnique({ where: { email: 'race-c1@ktl.re.kr' } }))!.employeeNo, 'race-c1')
  })

  it('9c) 4차 리뷰 1: ADMIN_EMAIL의 _·%는 와일드카드가 아니다 — 패턴에 맞는 일반 계정은 연결·200, ADMIN_EMAIL 계정은 403', async () => {
    const p = prisma()
    const SEL = { id: true, isActive: true, employeeNo: true, email: true, systemRole: true } as const
    const db: KtlUserDb = {
      user: {
        findUnique: (a) => p.user.findUnique({ where: a.where, select: SEL }),
        updateMany: (a) => p.user.updateMany({ where: a.where, data: a.data }),
        create: (a) => p.user.create({ data: a.data, select: SEL }),
      },
    }
    const otp = async (loginId: string, adminEmail: string) => {
      const token = await signPendingToken(loginId)
      const r: AuthRequest = {
        headers: new Headers({ 'content-type': 'application/json', origin: ORIGIN, host: 'wbs.test.invalid:30508', [PEER_ADDR_HEADER]: '10.244.3.9' }),
        cookie: (name) => (name === PENDING_COOKIE ? token : undefined),
        json: async () => ({ loginId, otp: '123456' }),
      }
      return handleKtlOtp(r, { db: p, env: ENV, hookInstalled: true, gates: patientGates(), verifyOtp: async () => ({ ok: true }), resolveUser: (id) => resolveKtlUser(db, id, { adminEmail }) })
    }
    // ADMIN_EMAIL 'a1_2@ktl.re.kr'(USER로 강등된 예외 주소 계정)과, ILIKE 패턴이라면 걸렸을 일반 계정 'a1b2@ktl.re.kr'
    await p.user.create({ data: { email: 'a1_2@ktl.re.kr', name: '예외 주소', passwordHash: 'x' } })
    await p.user.create({ data: { email: 'a1b2@ktl.re.kr', name: '일반', passwordHash: 'x' } })
    await p.user.create({ data: { email: 'pct1@ktl.re.kr', name: '일반2', passwordHash: 'x' } })
    for (let i = 0; i < 2; i++) {
      // 두 번(첫 연결 + 사번으로 찾은 재로그인) 모두 정상 — 이전에는 매번 KtlClaimRace 두 번 → 500
      const r = await otp('a1b2', ' A1_2@ktl.re.kr ')
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.cookies.some((c) => c.name === SESSION_COOKIE_NAME && c.value), true)
    }
    assert.equal((await p.user.findUnique({ where: { email: 'a1b2@ktl.re.kr' } }))!.employeeNo, 'a1b2')
    assert.equal((await otp('pct1', '%@ktl.re.kr')).status, 200) // %도 와일드카드 아님
    const adm = await otp('a1_2', 'a1_2@ktl.re.kr')
    assert.equal(adm.status, 403)
    assert.equal(adm.cookies.some((c) => c.name === SESSION_COOKIE_NAME && c.value), false)
    assert.equal((await p.user.findUnique({ where: { email: 'a1_2@ktl.re.kr' } }))!.employeeNo, null)
  })

  const ENV = { NODE_ENV: 'production', KTL_AUTH_AES_KEY: 'int-test-dummy-key' }
  const req = (body: unknown, peer: string): AuthRequest => ({
    headers: new Headers({ 'content-type': 'application/json', origin: ORIGIN, host: 'wbs.test.invalid:30508', [PEER_ADDR_HEADER]: peer, 'x-forwarded-for': '203.0.113.200' }),
    cookie: () => undefined,
    json: async () => body,
  })
  const deps = (): AuthDeps => ({
    db: prisma(),
    env: ENV,
    hookInstalled: true,
    gates: patientGates(),
    // 사번 GOOD + 비밀번호 right만 성공, 나머지는 그룹웨어 거부
    verifyCredentials: async (id, pw) => (id === 'GOOD' && pw === 'right' ? { ok: true } : { ok: false, kind: 'rejected', message: 'x' }),
    findPasswordUser: async (email) => (email === 'good@example.com' ? { id: 'u-good', email, isActive: true, passwordHash: 'h', employeeNo: null, systemRole: 'USER' } : null),
    verifyPassword: async (plain, hash) => hash === 'h' && plain === 'right',
    resolveUser: async () => ({ kind: 'session', userId: 'u', created: false }),
  })
  const ktlFail = async (n: number, peer: (i: number) => string, from = 0) => {
    const st: number[] = []
    for (let i = from; i < from + n; i++) st.push((await handleKtlLogin(req({ loginId: `bad-${i}`, password: 'x' }, peer(i)), deps())).status)
    return st
  }
  const pwFail = async (n: number, peer: (i: number) => string, from = 0) => {
    const st: number[] = []
    for (let i = from; i < from + n; i++) st.push((await handlePasswordLogin(req({ email: `bad-${i}@example.com`, password: 'x' }, peer(i)), deps())).status)
    return st
  }
  const sumKeys = async (prefix: string) => (await prisma().rateLimitBucket.findMany({ where: { key: { startsWith: prefix } } })).reduce((s, r) => s + r.count, 0)
  const PRIVATE = '10.244.3.7' // SNAT된 노드·tls-edge 주소처럼 보이는 사설 소켓

  it('10) 사설 소켓: 한 IP가 서로 다른 사번으로 30회·101회 실패해도 다른 사번의 올바른 자격 증명은 성공(IP 버킷 없음, 전역은 관찰용 계수만)', async () => {
    assert.ok((await ktlFail(30, () => PRIVATE)).every((s) => s === 401))
    assert.equal((await handleKtlLogin(req({ loginId: 'GOOD', password: 'right' }, PRIVATE), deps())).status, 200)
    assert.ok((await ktlFail(71, () => PRIVATE, 30)).every((s) => s === 401)) // 누적 101회
    assert.equal((await handleKtlLogin(req({ loginId: 'GOOD', password: 'right' }, PRIVATE), deps())).status, 200)
    assert.equal(await sumKeys('login-fail:ktl:ip:'), 0)
    assert.equal(await sumKeys('login-fail:ktl:global-observe'), 101) // 관찰용 별도 키로는 센다
    assert.equal((await prisma().rateLimitBucket.count({ where: { key: 'login-fail:ktl:global' } })), 0)
    // 사설 쪽 101회 실패가 공인 사용자의 전역 차단도 만들지 않는다
    assert.equal((await handleKtlLogin(req({ loginId: 'GOOD', password: 'right' }, '198.51.100.20'), deps())).status, 200)
  })

  it('11) 사설 소켓(이메일 경로): 30회·101회 실패 뒤에도 다른 이메일의 올바른 비밀번호는 성공', async () => {
    assert.ok((await pwFail(30, () => PRIVATE)).every((s) => s === 401))
    assert.equal((await handlePasswordLogin(req({ email: 'good@example.com', password: 'right' }, PRIVATE), deps())).status, 200)
    assert.ok((await pwFail(71, () => PRIVATE, 30)).every((s) => s === 401))
    assert.equal((await handlePasswordLogin(req({ email: 'good@example.com', password: 'right' }, PRIVATE), deps())).status, 200)
    assert.equal(await sumKeys('login-fail:password:ip:'), 0)
    assert.equal(await sumKeys('login-fail:password:global-observe'), 101)
    assert.equal((await prisma().rateLimitBucket.count({ where: { key: 'login-fail:password:global' } })), 0)
    assert.equal((await handlePasswordLogin(req({ email: 'good@example.com', password: 'right' }, '198.51.100.21'), deps())).status, 200)
  })

  it('12) 대조 — 공인 소켓: 한 IP 30회 실패 뒤 31번째는 올바른 자격 증명도 429(IP 버킷), 서로 다른 공인 IP 100회 실패 뒤 전역 429', async () => {
    const PUB = '198.51.100.10'
    assert.ok((await ktlFail(30, () => PUB)).every((s) => s === 401))
    assert.equal((await handleKtlLogin(req({ loginId: 'GOOD', password: 'right' }, PUB), deps())).status, 429)
    assert.equal(await sumKeys(`login-fail:ktl:ip:${PUB}`), 30)
    await truncateAll(prisma())
    // 전역: 100개의 서로 다른 공인 주소(각 1회) → 새 공인 주소의 올바른 자격 증명도 429
    const pub = (i: number) => `203.0.${Math.floor(i / 250)}.${(i % 250) + 1}`
    assert.ok((await pwFail(100, pub)).every((s) => s === 401))
    assert.equal((await handlePasswordLogin(req({ email: 'good@example.com', password: 'right' }, '192.0.2.77'), deps())).status, 429)
    // 같은 상태에서 사설 소켓은 전역 차단을 받지 않는다
    assert.equal((await handlePasswordLogin(req({ email: 'good@example.com', password: 'right' }, PRIVATE), deps())).status, 200)
  })
})
