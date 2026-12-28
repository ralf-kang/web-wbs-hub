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
import { parseCidrList as parseInternalCidrs, canonicalIp } from '../src/lib/cidr'
import { NON_PUBLIC_RANGES, isPublicIp } from '../src/lib/ip-class'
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
/** 서로 다른 공인 주소(문서용 TEST-NET-3 203.0.113.0/24 + 그 이웃 대역) */
const pubIp = (i: number) => `203.0.${113 + Math.floor(i / 250)}.${(i % 250) + 1}`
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
    // 전역 차단은 공인 주소에서만 — 서로 다른 공인 주소 300개(각 1회)
    for (let i = 0; i < 300; i++) if (await tryAs('ktl', `rand${i}`, now, 'rejected', pubIp(i))) allowed++
    assert.equal(allowed, LOGIN_THROTTLE.ktl.globalFails)
    assert.equal([...buckets.keys()].some((k) => k.includes(':rand299|')), false)
    // 이메일 경로의 전역은 사번 경로와 별도 버킷
    assert.equal(await tryAs('password', 'a@example.com', now, 'rejected', pubIp(999)), true)
    // 사설·주소 불명 출처는 같은 상태에서도 전역에 막히지 않는다(관찰용 계수만)
    assert.equal(await tryAs('ktl', 'priv-ok', now, 'rejected', '10.1.2.3'), true)
    assert.equal(await tryAs('ktl', 'null-ok', now, 'rejected', null), true)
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
      assert.equal(has('login-fail:ktl:global-observe|'), false)
    } finally {
      Object.assign(throttleHooks, orig)
      console.error = err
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

describe('TRUSTED_PROXY_CIDRS 목록 파서(src/lib/cidr.ts) — 넓은 대역·IPv6 표기 우회 차단', () => {
  it('CIDR 파싱: IPv4·IPv6·IPv4-mapped IPv6, 접두 생략 = 단일 주소, 잘못된 값·너무 넓은 접두는 무시', () => {
    const p = parseInternalCidrs(' 10.244.0.0/16 ,192.168.0.1, ::ffff:172.16.0.0/108, FD00::/48, bogus, 10.0.0.0/33, 0.0.0.0/0, 10.0.0.0/7, ::/0, ::ffff:1.2.3.4/80, 10.1.2.3/abc, 300.1.1.1/8,,')
    assert.deepEqual(p.valid, ['10.244.0.0/16', '192.168.0.1/32', '172.16.0.0/12', 'fd00::/48'])
    assert.deepEqual(p.invalid, ['bogus', '10.0.0.0/33', '0.0.0.0/0', '10.0.0.0/7', '::/0', '::ffff:1.2.3.4/80', '10.1.2.3/abc', '300.1.1.1/8'])
    for (const ip of ['10.244.0.1', '10.244.255.254', '::ffff:10.244.3.4', '::ffff:af4:304', '172.31.9.9', '::FFFF:172.16.0.1', '192.168.0.1', 'fd00::1', 'FD00:0:0:0::abcd']) assert.equal(p.contains(ip), true, ip)
    for (const ip of ['10.245.0.1', '192.168.0.2', '172.32.0.1', 'fd01::1', '8.8.8.8', 'garbage', '', null]) assert.equal(p.contains(ip), false, String(ip))
  })
  it('IPv6 표기로 넓은 대역 차단을 우회하지 못한다: IPv4-mapped 범위 전체를 덮으면 무효, 범위 안은 IPv4로 바꿔 /8 규칙', () => {
    // 모든 IPv4를 덮는 IPv6 표기(2차 리뷰 재현값) → 무효
    const bad = ['::/32', '::ffff:0:0/96', '0:0:0:0:0:ffff:0.0.0.0/96', '::/64', '0::ffff:0:0/96', '::ffff:0:0/100', '::ffff:0.0.0.0/103']
    const pb = parseInternalCidrs(bad.join(','))
    assert.deepEqual([pb.valid, pb.invalid], [[], bad])
    for (const ip of ['1.2.3.4', '10.0.0.1', '::ffff:1.2.3.4', '::ffff:102:304']) assert.equal(pb.contains(ip), false, ip)
    // 경계값: mapped 범위 안 /104 = IPv4 /8 → 허용(정규화된 IPv4로), 16진·전체 표기 모두 같은 판정
    const good = parseInternalCidrs('::ffff:0a00:0/104, 0:0:0:0:0:ffff:ac10:0/108, 0:0:0:0:0:FFFF:192.168.0.1, ::ffff:c0a8:0/120')
    assert.deepEqual(good.valid, ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.1/32', '192.168.0.0/24'])
    assert.deepEqual(good.invalid, [])
    for (const ip of ['10.200.1.1', '::ffff:10.200.1.1', '::ffff:ac1f:1', '172.20.0.1', '192.168.0.77']) assert.equal(good.contains(ip), true, ip)
    for (const ip of ['11.0.0.1', '172.32.0.1', '192.168.1.1']) assert.equal(good.contains(ip), false, ip)
    // `::/96`(IPv4-compatible, 폐기된 형식)은 mapped 범위와 겹치지 않아 IPv4 주소와 맞지 않는다 → IPv6 /96으로 허용(실측: BlockList가 IPv4 check에 매칭 안 함)
    const compat = parseInternalCidrs('::/96')
    assert.deepEqual(compat.valid, ['::/96'])
    assert.equal(compat.contains('1.2.3.4'), false)
    // IPv4 /8 규칙에 걸리는 mapped 표기(/103 = IPv4 /7)는 무효, mapped 밖의 IPv6는 /32 규칙 그대로
    assert.deepEqual(parseInternalCidrs('::ffff:0a00:0/103, 2001:db8::/32, 2001:db8::/31').invalid, ['::ffff:0a00:0/103', '2001:db8::/31'])
  })
})

describe('주소 분류 — 공인 주소에만 주소 기준 한도(3차 결정 1·2, src/lib/ip-class.ts)', () => {
  beforeEach(() => {
    fake.reset()
    knobs.clock = () => new Date('2026-12-27T01:00:00Z')
  })
  const countUntilBlocked = async (ip: string | null, prefix: string, scope: LoginScope, rule?: Rule, cap = 200) => {
    let n = 0
    while (n < cap && (await tryAs(scope, `${prefix}${n}`, null, 'rejected', ip, rule))) n++
    return n
  }

  it('isPublicIp: RFC1918·127/8·169.254/16·100.64/10·0/8·::1·::·fc00::/7·fe80::/10과 그 IPv4-mapped 표기(16진 포함)는 공인 아님, 주소 불명도 아님', () => {
    assert.deepEqual([...NON_PUBLIC_RANGES], ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '::1/128', '::/128', 'fc00::/7', 'fe80::/10'])
    for (const ip of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', '0.0.0.0',
      '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', '::ffff:10.1.2.3', '::ffff:a01:203', '0:0:0:0:0:ffff:192.168.0.1', '::FFFF:C0A8:1', '::ffff:7f00:1', null, '', 'garbage', '1.2.3']) {
      assert.equal(isPublicIp(ip), false, String(ip))
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '100.63.255.255', '100.128.0.1', '203.0.113.5', '2001:db8::1', '2606:4700::1111', 'fec0::1', '::ffff:8.8.8.8', '::ffff:808:808']) {
      assert.equal(isPublicIp(ip), true, ip)
    }
    assert.equal(canonicalIp('::ffff:a01:203'), '10.1.2.3')
  })
  it('사설 주소·주소 불명: IP 버킷을 만들지 않고(200명 통과), 전역은 관찰용으로만 센다(거부 없음)', async () => {
    for (const ip of ['10.244.1.7', '192.168.0.1', '::ffff:172.16.5.5', 'fd00::5', null]) {
      fake.reset()
      knobs.clock = () => new Date('2026-12-27T01:00:00Z')
      assert.equal(await countUntilBlocked(ip, 'p-', 'ktl'), 200, String(ip))
      assert.equal(has('login-fail:ktl:ip:'), false)
      assert.equal(valueOf('login-fail:ktl:global-observe|'), 200) // 관찰용 별도 키에는 쌓인다
      assert.equal(has('login-fail:ktl:global|'), false) // 공인 요청이 선검사하는 전역 키는 건드리지 않는다
    }
  })
  it('공인 주소: 기존 값 그대로 — 한 IP 30회, 서로 다른 공인 IP 전역 100회', async () => {
    assert.equal(await countUntilBlocked('203.0.113.50', 'o-', 'otp'), 30)
    fake.reset()
    knobs.clock = () => new Date('2026-12-27T01:00:00Z')
    let n = 0
    while (n < 300 && (await tryAs('password', `g${n}`, null, 'rejected', pubIp(n)))) n++
    assert.equal(n, 100)
  })
  it('사설 주소에서도 식별자 한도(사번 30분 3회·OTP 10분 5회)는 그대로', async () => {
    let n = 0
    while (n < 20 && (await tryAs('ktl', 'priv-emp', null, 'rejected', '10.244.1.7'))) n++
    assert.equal(n, 3)
    n = 0
    while (n < 20 && (await tryAs('otp', 'priv-emp', null, 'rejected', null))) n++
    assert.equal(n, 5)
  })
  it('공인 전역이 찬 상태에서도 사설 출처 요청은 막히지 않는다(반대로 사설 실패는 공인 판정에 합산된다 — 같은 버킷)', async () => {
    for (let i = 0; i < 100; i++) await tryAs('ktl', `pub${i}`, null, 'rejected', pubIp(i))
    assert.equal(await tryAs('ktl', 'pub-next', null, 'rejected', pubIp(500)), false)
    assert.equal(await tryAs('ktl', 'priv-next', null, 'rejected', '10.0.0.9'), true)
  })
  it('게이트 IP당 자리: 사설·주소 불명은 상한 없음(전체 자리만), 공인은 4', async () => {
    const burst = async (ip: string | null, n: number) => {
      const g = freshGates()
      const res = await Promise.all(Array.from({ length: n }, (_, i) => attemptLogin(db, { scope: 'ktl', id: `${ip}-u${i}`, ip }, async () => (await sleep(30), { outcome: 'ok' as const, value: null }), { gates: g })))
      return res.filter((r) => r.kind === 'done').length
    }
    assert.equal(await burst('10.244.1.7', 30), 30)
    assert.equal(await burst(null, 30), 30)
    assert.equal(await burst('203.0.113.50', 30), 4)
  })
  it('4차 결정 a: 게이트 IP당 자리 키도 정규화된 주소 — 같은 공인 주소의 표기 변형 5개가 동시에 오면 5번째는 busy', async () => {
    const g = freshGates()
    const spellings = ['8.8.8.8', '::ffff:8.8.8.8', '::ffff:0808:0808', '0:0:0:0:0:ffff:808:808', '::FFFF:808:808']
    let started = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const runs = spellings.map((ip, i) =>
      attemptLogin(db, { scope: 'ktl', id: `gk-${i}`, ip }, async () => {
        started++
        await gate
        return { outcome: 'ok' as const, value: null }
      }, { gates: g }))
    // 자리를 얻은 4개가 업스트림에 들어갈 때까지 기다린 뒤 풀어 준다(5번째는 IP당 상한으로 즉시 busy)
    for (let t = 0; t < 200 && started < 4; t++) await sleep(5)
    await sleep(20)
    assert.equal(started, 4)
    release()
    const res = await Promise.all(runs)
    assert.equal(res.filter((r) => r.kind === 'busy').length, 1)
    assert.equal(res.filter((r) => r.kind === 'done').length, 4)
  })
  it('특권 없음: ip-class는 한도·관측 로그·판정 방식 표시에만 쓰인다, 가드·세션·권한은 IP를 보지 않는다', () => {
    const walk = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]))
    const src = walk('src').filter((f) => /\.(ts|tsx)$/.test(f))
    const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8')
    assert.deepEqual(src.filter((f) => /from '[^']*ip-class'/.test(read(f))).sort(), ['src/lib/client-ip.ts', 'src/lib/login-throttle.ts'])
    assert.equal(fs.existsSync(path.join(root, 'src/lib/ip-budget.ts')), false) // 헤어핀 5배 제거
    for (const f of ['src/server/auth-guard.ts', 'src/proxy.ts', 'src/lib/permissions.ts', 'src/lib/session.ts', 'src/lib/ktl-user.ts']) {
      assert.doesNotMatch(read(f), /getClientIp|resolveClientIp|ip-class|isPublicIp|x-forwarded-for|peer-addr|192\.168/i, f)
    }
  })
})
