/**
 * 로그인 실패 한도(src/lib/login-throttle.ts) — 가짜 DB로 돈다(실제 PG 시험은 tests/integration/login-throttle.test.ts).
 * 근거(원본 시험): work-library bf38b8d tests/unauth-exposure.test.ts「로그인 실패 제한(서비스)」「헤어핀 5배」→ node:test.
 * 차이: LDAP 대신 이 서비스 고유 scope 'password'(이메일 로그인, 사번과 같은 숫자).
 */
import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ConcurrencyGate } from '../src/lib/login-gate'
import { HAIRPIN_IP_BUDGET_MULTIPLIER, HAIRPIN_NAT_ADDR, ipBudget } from '../src/lib/ip-budget'
import { LOGIN_GATE_OPTIONS, LOGIN_THROTTLE, attemptLogin, throttleHooks, throttleId, type LoginScope, type Rule } from '../src/lib/login-throttle'
import { createFakeDb } from './helpers/fake-db'

const root = path.resolve(__dirname, '..', '..')
const fake = createFakeDb()
const { db, buckets, knobs } = fake
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type Outcome = 'ok' | 'rejected' | 'unreachable'
const freshGates = () => ({ db: new ConcurrencyGate(LOGIN_GATE_OPTIONS.db), upstream: new ConcurrencyGate(LOGIN_GATE_OPTIONS.upstream) })

/** DB 시각을 now로 두고 시도 — 업스트림 결과를 outcome으로 흉내 낸다. 업스트림까지 갔으면 true. */
async function tryAs(scope: LoginScope, id: string, now: Date | null, outcome: Outcome = 'rejected', ip: string | null = null, rule?: Rule) {
  if (now) knobs.clock = () => now
  const r = await attemptLogin(db, { scope, id, ip }, async () => ({ outcome, value: null }), { rule, gates: freshGates() })
  return r.kind === 'done'
}
const fail = (scope: LoginScope, id: string, now: Date) => tryAs(scope, id, now, 'rejected')
const has = (prefix: string) => [...buckets.keys()].some((k) => k.startsWith(prefix))
const valueOf = (prefix: string) => [...buckets.entries()].find(([k]) => k.startsWith(prefix))?.[1]

describe('한도 값(기준 §4.2 숫자 그대로)', () => {
  it('사번·OTP·이메일 규칙과 게이트 설정', () => {
    assert.deepEqual(LOGIN_THROTTLE.ktl, { idFails: 3, idWindowSec: 1800, idDayFails: 10, ipFails: 30, ipWindowSec: 600, globalFails: 100, globalWindowSec: 300, unreachFails: 10, unreachWindowSec: 1800 })
    assert.deepEqual(LOGIN_THROTTLE.otp, { idFails: 5, idWindowSec: 600, idDayFails: 20, ipFails: 30, ipWindowSec: 600, unreachFails: 10, unreachWindowSec: 1800 })
    assert.deepEqual(LOGIN_THROTTLE.password, LOGIN_THROTTLE.ktl) // 주인 결정: 이메일 로그인도 같은 숫자
    assert.deepEqual(LOGIN_GATE_OPTIONS, {
      db: { concurrency: 2, maxQueue: 256, maxWaitMs: 1000, maxPerIp: 4 },
      upstream: { concurrency: 8, maxQueue: 256, maxWaitMs: 3000, maxPerIp: 4 },
    })
    assert.equal(throttleId(' ＥＭＰ０１\t'), 'emp01')
    assert.equal(throttleId('x'.repeat(200)).length, 128)
  })
  it('잠금 키 접두어는 wbs:login-throttle:', () => {
    assert.match(fs.readFileSync(path.join(root, 'src/lib/login-throttle.ts'), 'utf8'), /`wbs:login-throttle:\$\{scope\}:\$\{tid\}`/)
  })
})

describe('로그인 실패 제한(서비스)', () => {
  beforeEach(() => fake.reset())

  for (const scope of ['ktl', 'password'] as const) {
    it(`${scope}: 식별자당 실패 3회까지 통과, 4번째부터 막힘(업스트림 미호출) — 대소문자·전각·공백 변형도 같은 버킷, 롤링 30분`, async () => {
      const now = new Date('2026-12-27T01:00:00Z')
      const ids = scope === 'ktl' ? ['Emp01', ' emp01 ', 'ＥＭＰ０１'] : ['Hong@Example.com', ' hong@example.com ', 'ｈｏｎｇ@example.com']
      for (const id of ids) assert.equal(await fail(scope, id, now), true, id)
      let called = false
      knobs.clock = () => now
      const r = await attemptLogin(db, { scope, id: ids[0].toLowerCase().trim(), ip: null }, async () => ((called = true), { outcome: 'rejected' as const, value: null }), { gates: freshGates() })
      assert.equal(r.kind, 'throttled')
      assert.equal(called, false) // 막힌 요청은 업스트림(그룹웨어·bcrypt)에 닿지 않는다
      assert.equal(await fail(scope, scope === 'ktl' ? 'emp02' : 'other@example.com', now), true) // 다른 식별자는 영향 없음
      assert.equal(await fail(scope, ids[0], new Date(now.getTime() + 30 * 60_000)), false) // 다음 창이어도 직전 창 합산
      assert.equal(await fail(scope, ids[0], new Date(now.getTime() + 60 * 60_000)), true) // 두 창 뒤에 풀림
    })
  }

  it('창 경계에서 몰아 넣어도 임의의 30분 구간 실패는 3회를 넘지 않는다(롤링)', async () => {
    const at = (hhmm: string) => new Date(`2026-12-27T${hhmm}:00Z`)
    for (let i = 0; i < 3; i++) assert.equal(await fail('ktl', 'park', at('01:29')), true)
    assert.equal(await fail('ktl', 'park', at('01:30')), false)
    assert.equal(await fail('ktl', 'park', at('01:59')), false)
    assert.equal(await fail('ktl', 'park', at('02:00')), true)
  })

  it('사번당 하루 실패 상한(10회)', async () => {
    let t = new Date('2026-12-27T00:00:00Z').getTime()
    let total = 0
    for (let w = 0; w < 12; w++, t += 60 * 60_000) while (await fail('ktl', 'choi', new Date(t))) total++
    assert.equal(total, LOGIN_THROTTLE.ktl.idDayFails)
  })

  it('성공은 횟수에 남지 않는다(환불, 0이 된 행 삭제)', async () => {
    const now = new Date('2026-12-27T01:00:00Z')
    for (let i = 0; i < 30; i++) assert.equal(await tryAs('ktl', 'ok-user', now, 'ok'), true)
    assert.equal(buckets.size, 0)
    for (let i = 0; i < 3; i++) await fail('ktl', 'emp09', now)
    for (let i = 0; i < 5; i++) assert.equal(await fail('ktl', 'emp09', now), false)
    assert.equal(valueOf('login-fail:ktl:id:emp09|'), 3)
  })

  it('연결 실패(unreachable)는 실패로 세지 않고 전역에도 안 들어가지만 사번당 30분 10회 별도 상한', async () => {
    const now = new Date('2026-12-27T01:00:00Z')
    let n = 0
    while (await tryAs('ktl', 'flaky', now, 'unreachable')) n++
    assert.equal(n, LOGIN_THROTTLE.ktl.unreachFails)
    assert.equal(has('login-fail:ktl:id:flaky|'), false)
    assert.equal(has('login-fail:ktl:global|'), false)
    assert.equal(await tryAs('ktl', 'flaky', new Date(now.getTime() + 30 * 60_000), 'unreachable'), true)
    assert.equal(await fail('ktl', 'other', now), true)
  })

  it('전역 실패 상한(5분 100회) — 실제 거부만 센다, 걸린 뒤에는 사번 행을 만들지 않는다', async () => {
    const now = new Date('2026-12-27T01:00:00Z')
    for (let i = 0; i < 150; i++) await tryAs('ktl', `fine${i}`, now, i % 2 ? 'ok' : 'unreachable')
    assert.equal(has('login-fail:ktl:global|'), false)
    fake.reset()
    let allowed = 0
    for (let i = 0; i < 300; i++) if (await fail('ktl', `rand${i}`, now)) allowed++
    assert.equal(allowed, LOGIN_THROTTLE.ktl.globalFails)
    assert.ok(buckets.size <= 1 + 2 * LOGIN_THROTTLE.ktl.globalFails!)
    assert.equal([...buckets.keys()].some((k) => k.includes(':rand299|')), false)
    // 이메일 경로의 전역은 사번 경로와 별도 버킷
    assert.equal(await fail('password', 'a@example.com', now), true)
  })

  it('IP 버킷: IP당 10분 30회 실패, 다른 IP는 영향 없음', async () => {
    const now = new Date('2026-12-27T01:00:00Z')
    for (let i = 0; i < 30; i++) assert.equal(await tryAs('ktl', `ipuser${i}`, now, 'rejected', '203.0.113.7'), true)
    assert.equal(await tryAs('ktl', 'ipuser-next', now, 'rejected', '203.0.113.7'), false)
    assert.equal(await tryAs('ktl', 'ipuser-next', now, 'rejected', '198.51.100.1'), true)
    assert.equal(valueOf('login-fail:ktl:ip:203.0.113.7|'), 30)
  })

  it('OTP는 사번당 10분 5회, 하루 20회', async () => {
    let t = new Date('2026-12-27T00:00:00Z').getTime()
    let total = 0
    for (let round = 0; round < 6; round++) {
      let n = 0
      while (await fail('otp', 'emp01', new Date(t))) n++
      total += n
      assert.equal(n, round < 4 ? 5 : 0)
      t += 10 * 60_000
    }
    assert.equal(total, 20)
  })

  it('같은 사번 동시 요청: 잠금을 못 잡으면 기다리지 않고 busy — 업스트림까지 간 것은 3건 이하', async () => {
    let calls = 0
    const gates = freshGates()
    const res = await Promise.all(
      Array.from({ length: 30 }, () => attemptLogin(db, { scope: 'ktl', id: 'edge01', ip: null }, async () => (calls++, await sleep(5), { outcome: 'rejected' as const, value: null }), { gates })),
    )
    assert.ok(calls <= 3, String(calls))
    assert.ok(res.every((r) => ['done', 'busy', 'throttled'].includes(r.kind)))
  })

  it('예외가 나면 앞에서 올린 식별자 버킷을 되돌리고 예외를 던진다', async () => {
    knobs.clock = () => new Date('2026-12-27T01:00:00Z')
    knobs.failOnKey = /:id-day:/
    await assert.rejects(attemptLogin(db, { scope: 'ktl', id: 'boom', ip: null }, async () => ({ outcome: 'rejected' as const, value: null }), { gates: freshGates() }), /db down/)
    assert.deepEqual([...buckets.entries()].filter(([, c]) => c > 0), [])
  })

  it('예약할 때 가끔(1%) 2일 지난 버킷을 정리한다', async () => {
    buckets.set(`login-fail:ktl:id:old|${new Date('2026-12-01T00:00:00Z').toISOString()}`, 2)
    const orig = Math.random
    Math.random = () => 0
    try {
      await tryAs('ktl', 'someone', null, 'ok')
    } finally {
      Math.random = orig
    }
    assert.equal([...buckets.keys()].some((k) => k.includes(':old|')), false)
  })

  it('사후 계수·환불 쓰기가 실패해도 요청은 정상, 전역은 과소 계수 쪽으로만', async () => {
    const orig = { ...throttleHooks }
    const err = console.error
    console.error = () => {}
    try {
      throttleHooks.countWide = async () => { throw Object.assign(new Error('db down'), { code: 'P1001' }) }
      throttleHooks.refund = async () => { throw Object.assign(new Error('db down'), { code: 'P1001' }) }
      knobs.clock = () => new Date('2026-12-27T01:00:00Z')
      for (let i = 0; i < 200; i++) {
        const r = await attemptLogin(db, { scope: 'ktl', id: `inj${i}`, ip: null }, async () => ({ outcome: i % 2 ? ('ok' as const) : ('rejected' as const), value: null }), { gates: freshGates() })
        assert.equal(r.kind, 'done')
      }
      assert.equal(has('login-fail:ktl:global|'), false)
    } finally {
      Object.assign(throttleHooks, orig)
      console.error = err
    }
  })
})

describe('헤어핀 NAT(192.168.0.1) — IP 단위 한도만 5배', () => {
  const HAIRPIN = '192.168.0.1'
  const OTHER = '203.0.113.50'
  beforeEach(() => {
    fake.reset()
    knobs.clock = () => new Date('2026-12-27T01:00:00Z')
  })
  const countUntilBlocked = async (ip: string, prefix: string, scope: LoginScope, rule?: Rule) => {
    let n = 0
    while (n < 1000 && (await tryAs(scope, `${prefix}${n}`, null, 'rejected', ip, rule))) n++
    return n
  }

  it('ipBudget: 정확히 그 주소만 5배', () => {
    assert.equal(HAIRPIN_NAT_ADDR, HAIRPIN)
    assert.equal(HAIRPIN_IP_BUDGET_MULTIPLIER, 5)
    assert.equal(ipBudget(30, HAIRPIN), 150)
    for (const ip of [OTHER, null, '192.168.0.10']) assert.equal(ipBudget(30, ip), 30)
  })
  it('IP 버킷: OTP 30 vs 150, 사번(전역 해제 규칙) 30 vs 150', async () => {
    assert.equal(await countUntilBlocked(OTHER, 'o-other-', 'otp'), 30)
    assert.equal(await countUntilBlocked(HAIRPIN, 'o-hair-', 'otp'), 150)
    const noGlobal = { ...LOGIN_THROTTLE.ktl, globalFails: undefined, globalWindowSec: undefined }
    assert.equal(await countUntilBlocked(OTHER, 'k-other-', 'ktl', noGlobal), 30)
    assert.equal(await countUntilBlocked(HAIRPIN, 'k-hair-', 'ktl', noGlobal), 150)
  })
  it('사번 한도(30분 3회)와 전역(5분 100회)에는 승수 없음', async () => {
    let n = 0
    while (n < 20 && (await tryAs('ktl', 'hair-emp', null, 'rejected', HAIRPIN))) n++
    assert.equal(n, 3)
    fake.reset()
    knobs.clock = () => new Date('2026-12-27T01:00:00Z')
    assert.equal(await countUntilBlocked(HAIRPIN, 'g-hair-', 'ktl'), 100)
  })
  it('게이트 IP당 자리도 5배: 헤어핀 동시 20명 통과, 다른 IP는 4명', async () => {
    const burst = async (ip: string, n: number) => {
      const g = freshGates()
      const res = await Promise.all(Array.from({ length: n }, (_, i) => attemptLogin(db, { scope: 'ktl', id: `${ip}-u${i}`, ip }, async () => (await sleep(30), { outcome: 'ok' as const, value: null }), { gates: g })))
      return res.filter((r) => r.kind === 'done').length
    }
    assert.equal(await burst(HAIRPIN, 20), 20)
    assert.equal(await burst(OTHER, 20), 4)
  })
  it('특권 없음: 주소 리터럴은 ip-budget.ts 한 곳, ip-budget 사용처는 한도 모듈뿐, 가드·세션·권한은 IP를 보지 않는다', () => {
    const walk = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]))
    const src = walk('src').filter((f) => /\.(ts|tsx)$/.test(f))
    const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8')
    assert.deepEqual(src.filter((f) => read(f).includes('192.168.0.1')), ['src/lib/ip-budget.ts'])
    assert.deepEqual(src.filter((f) => /from '(\.\/|@\/lib\/)ip-budget'/.test(read(f))).sort(), ['src/lib/login-gate.ts', 'src/lib/login-throttle.ts'])
    for (const f of ['src/server/auth-guard.ts', 'src/proxy.ts', 'src/lib/permissions.ts', 'src/lib/session.ts', 'src/lib/ktl-user.ts']) {
      assert.doesNotMatch(read(f), /getClientIp|resolveClientIp|ip-budget|x-forwarded-for|peer-addr|192\.168/i, f)
    }
  })
})

describe('운영 문서(docs/login-throttle-ops.md) ↔ 코드 키 일치', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/login-throttle-ops.md'), 'utf8').replace(/\r\n/g, '\n')
  it('scope별 식별자·IP·전역·연결 실패 키 접두어가 문서에 모두 있다', () => {
    for (const scope of ['ktl', 'otp', 'password'] as const) {
      for (const k of [`login-fail:${scope}:id:`, `login-fail:${scope}:id-day:`, `login-fail:${scope}:ip:`, `login-unreach:${scope}:id:`]) assert.ok(doc.includes(`'${k}'`), k)
    }
    for (const k of ['login-fail:ktl:global', 'login-fail:password:global']) assert.ok(doc.includes(`'${k}'`), k)
  })
  it('식별자 정규화 SQL이 앱(throttleId)과 같은 규칙(NFKC·모든 공백 trim·소문자·128자)', () => {
    assert.match(doc, /left\(lower\(regexp_replace\(normalize\(:'id', NFKC\), '\^\[\[:space:\]\]\+\|\[\[:space:\]\]\+\$', '', 'g'\)\), 128\)/)
    assert.doesNotMatch(doc, /btrim\(normalize/)
  })
})
