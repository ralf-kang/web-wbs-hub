/**
 * 로그인 라우트 처리 본문(src/lib/auth-handlers.ts) — 가짜 DB·가짜 그룹웨어로 라우트 수준 동작을 고정한다.
 * 근거(원본 시험): work-library bf38b8d tests/unauth-exposure.test.ts「POST /api/auth/login」「POST /api/auth/otp」→ node:test.
 * 실제 그룹웨어를 호출하지 않는다(verifyCredentials·verifyOtp 주입).
 */
import { before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashPassword } from '../src/lib/auth'
import { handleKtlLogin, handleKtlOtp, handlePasswordLogin, throttleLogLine, type AuthDeps, type AuthRequest, type AuthResult, type PasswordUserRow } from '../src/lib/auth-handlers'
import { KTL_REJECTED_MESSAGE, KTL_UNAVAILABLE_MESSAGE, OTP_REJECTED_MESSAGE, PASSWORD_REJECTED_MESSAGE } from '../src/lib/auth-messages'
import { PEER_ADDR_HEADER } from '../src/lib/client-ip'
import type { UpstreamResult } from '../src/lib/ktl'
import { PENDING_COOKIE, signPendingToken } from '../src/lib/ktl-pending'
import { ConcurrencyGate } from '../src/lib/login-gate'
import { LOGIN_GATE_OPTIONS } from '../src/lib/login-throttle'
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, verifySessionToken } from '../src/lib/session'
import { createFakeDb, ensureTestAuthSecret } from './helpers/fake-db'

const fake = createFakeDb()
const ORIGIN = 'http://127.0.0.1:3099'
// 임직원 라우트는 키가 있어야 동작한다(결정 E). 실제 그룹웨어는 부르지 않으므로(verify 주입) 시험용 자리 값.
const DEV = { NODE_ENV: 'development', KTL_AUTH_AES_KEY: 'route-test-dummy-key' }

function req(body: unknown, opts: { cookies?: Record<string, string>; headers?: Record<string, string> } = {}): AuthRequest {
  const headers = new Headers({ 'content-type': 'application/json', origin: ORIGIN, host: '127.0.0.1:3099', ...(opts.headers ?? {}) })
  return { headers, cookie: (n) => opts.cookies?.[n], json: async () => body }
}

function upstream(result: UpstreamResult | (() => UpstreamResult), delayMs = 0) {
  const calls: string[][] = []
  const fn = async (...args: string[]) => {
    calls.push(args)
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
    return typeof result === 'function' ? result() : result
  }
  return { fn, calls }
}
const OK: UpstreamResult = { ok: true }
const REJECT = (message = '그룹웨어 원문 메시지: 존재하지 않는 사번') : UpstreamResult => ({ ok: false, kind: 'rejected', message })
const DOWN: UpstreamResult = { ok: false, kind: 'unreachable', message: '인증 서버에 연결할 수 없습니다.' }

function deps(extra: Partial<AuthDeps> = {}): AuthDeps {
  return {
    db: fake.db,
    gates: { db: new ConcurrencyGate(LOGIN_GATE_OPTIONS.db), upstream: new ConcurrencyGate(LOGIN_GATE_OPTIONS.upstream) },
    env: DEV,
    resolveUser: async () => ({ kind: 'session', userId: 'user-1', created: false }),
    ...extra,
  }
}
const cookieOf = (r: AuthResult, name: string) => r.cookies.find((c) => c.name === name)

before(() => ensureTestAuthSecret())
beforeEach(() => fake.reset())
// 429 로그 줄 수집(출력은 그대로 둔다) — 4차 결정 a: 로그도 정규화된 주소를 쓰는지 확인
const warned: string[] = []
const realWarn = console.warn.bind(console)
console.warn = (...args: unknown[]) => {
  warned.push(args.map(String).join(' '))
  realWarn(...args)
}
beforeEach(() => {
  warned.length = 0
})

describe('POST /api/auth/ktl/login — 사번·비밀번호', () => {
  it('성공 → pending 쿠키(5분, Path=/api/auth, httpOnly·Lax, Secure는 COOKIE_SECURE=1일 때만), 세션은 주지 않음', async () => {
    const up = upstream(OK)
    const r = await handleKtlLogin(req({ loginId: ' E1001 ', password: 'pw' }), deps({ verifyCredentials: up.fn }))
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: true, step: 2 })
    assert.deepEqual(up.calls, [[' E1001 ', 'pw']]) // 입력 그대로 넘기고 ktl.ts가 trim(대소문자 유지)
    const p = cookieOf(r, PENDING_COOKIE)!
    assert.deepEqual({ path: p.path, maxAge: p.maxAge, httpOnly: p.httpOnly, sameSite: p.sameSite, secure: p.secure }, { path: '/api/auth', maxAge: 300, httpOnly: true, sameSite: 'lax', secure: false })
    assert.equal(cookieOf(r, SESSION_COOKIE_NAME), undefined)
    const s = await handleKtlLogin(req({ loginId: 'E1001', password: 'pw' }), deps({ verifyCredentials: upstream(OK).fn, env: { ...DEV, COOKIE_SECURE: '1' } }))
    assert.equal(cookieOf(s, PENDING_COOKIE)!.secure, true)
  })

  it('거부 문구는 그룹웨어 메시지와 무관하게 고정(사번 존재 여부 노출 없음)', async () => {
    const a = await handleKtlLogin(req({ loginId: 'nobody', password: 'pw' }), deps({ verifyCredentials: upstream(REJECT('없는 사번')).fn }))
    const b = await handleKtlLogin(req({ loginId: 'E1001', password: 'bad' }), deps({ verifyCredentials: upstream(REJECT('비밀번호 불일치 3회')).fn }))
    assert.deepEqual([a.status, a.body], [401, { error: KTL_REJECTED_MESSAGE }])
    assert.deepEqual([b.status, b.body], [401, { error: KTL_REJECTED_MESSAGE }])
  })

  it('사번당 3회 실패 후 4번째는 429이고 그룹웨어를 호출하지 않는다', async () => {
    const up = upstream(REJECT())
    for (let i = 0; i < 3; i++) assert.equal((await handleKtlLogin(req({ loginId: 'E2002', password: 'x' }), deps({ verifyCredentials: up.fn }))).status, 401)
    const r = await handleKtlLogin(req({ loginId: 'e2002', password: 'x' }), deps({ verifyCredentials: up.fn }))
    assert.equal(r.status, 429)
    assert.equal(up.calls.length, 3)
  })

  it('동시에 30건을 쏴도 그룹웨어 호출은 3회 이하(예약이 호출보다 앞선다)', async () => {
    const up = upstream(REJECT(), 20)
    const d = deps({ verifyCredentials: up.fn })
    const res = await Promise.all(Array.from({ length: 30 }, () => handleKtlLogin(req({ loginId: 'E3003', password: 'x' }), d)))
    assert.ok(up.calls.length >= 1 && up.calls.length <= 3, String(up.calls.length))
    assert.ok(res.every((r) => r.status === 401 || r.status === 429))
  })

  it('그룹웨어 연결 실패는 503, 실패 횟수에 넣지 않고 사번당 30분 10회 별도 상한', async () => {
    const down = upstream(DOWN)
    for (let i = 0; i < 10; i++) assert.equal((await handleKtlLogin(req({ loginId: 'E4004', password: 'x' }), deps({ verifyCredentials: down.fn }))).status, 503)
    assert.equal((await handleKtlLogin(req({ loginId: 'E4004', password: 'x' }), deps({ verifyCredentials: down.fn }))).status, 429)
    assert.equal(down.calls.length, 10)
    assert.equal(fake.sum('login-fail:ktl:id:e4004|'), 0)
    // 실패 버킷은 비어 있어 다른 결과(거부)는 여전히 3회까지 — 연결 실패 상한이 걸린 동안은 막힌다(대입 창 방지)
  })

  it('CSRF: JSON 아니면 415, Origin 없음·다른 호스트면 403 — 그룹웨어 호출·한도 예약 없음', async () => {
    const up = upstream(OK)
    const d = deps({ verifyCredentials: up.fn })
    assert.equal((await handleKtlLogin(req({ loginId: 'E1', password: 'p' }, { headers: { 'content-type': 'text/plain' } }), d)).status, 415)
    assert.equal((await handleKtlLogin(req({ loginId: 'E1', password: 'p' }, { headers: { origin: 'http://evil.example' } }), d)).status, 403)
    const noOrigin: AuthRequest = { headers: new Headers({ 'content-type': 'application/json', host: '127.0.0.1:3099' }), cookie: () => undefined, json: async () => ({ loginId: 'E1', password: 'p' }) }
    assert.equal((await handleKtlLogin(noOrigin, d)).status, 403)
    assert.equal(up.calls.length, 0)
    assert.equal(fake.buckets.size, 0)
  })

  it('입력 형식 오류 400(사번에 @·공백, 빈 값, 64자 초과) — 그룹웨어 미호출', async () => {
    const up = upstream(OK)
    for (const b of [{ loginId: 'a@b', password: 'p' }, { loginId: 'a b', password: 'p' }, { loginId: '', password: 'p' }, { loginId: 'x'.repeat(65), password: 'p' }, { loginId: 'E1' }]) {
      assert.equal((await handleKtlLogin(req(b), deps({ verifyCredentials: up.fn }))).status, 400, JSON.stringify(b))
    }
    assert.equal(up.calls.length, 0)
  })

  it('결정 B: 운영인데 IP 판정 수단(preload·TRUST_PROXY)이 없어도 막지 않는다 — IP 버킷만 건너뛰고 사번 한도는 그대로', async () => {
    const up = upstream(REJECT())
    const env = { ...DEV, NODE_ENV: 'production' }
    for (let i = 0; i < 3; i++) assert.equal((await handleKtlLogin(req({ loginId: 'E5005', password: 'x' }), deps({ verifyCredentials: up.fn, env, hookInstalled: false }))).status, 401)
    assert.equal((await handleKtlLogin(req({ loginId: 'E5005', password: 'x' }), deps({ verifyCredentials: up.fn, env, hookInstalled: false }))).status, 429)
    assert.equal(up.calls.length, 3)
    assert.equal(fake.sum('login-fail:ktl:ip:'), 0)
  })

  it('결정 E: KTL_AUTH_AES_KEY가 없으면 사번·OTP 라우트 모두 503 안내 문구 — 한도 예약(attemptLogin)·그룹웨어 호출 없음', async () => {
    const up = upstream(OK)
    const env = { NODE_ENV: 'production' }
    const a = await handleKtlLogin(req({ loginId: 'E1', password: 'p' }), deps({ verifyCredentials: up.fn, env, hookInstalled: true }))
    const c = { [PENDING_COOKIE]: await signPendingToken('E1') }
    const b = await handleKtlOtp(req({ loginId: 'E1', otp: '123456' }, { cookies: c }), deps({ verifyOtp: up.fn, env: { ...env, KTL_AUTH_AES_KEY: '  ' }, hookInstalled: true }))
    for (const r of [a, b]) assert.deepEqual([r.status, r.body, r.cookies], [503, { error: KTL_UNAVAILABLE_MESSAGE }, []])
    assert.equal(up.calls.length, 0)
    assert.equal(fake.buckets.size, 0)
    // CSRF 검사는 그보다 먼저(키 상태를 출처가 다른 요청에 알려 주지 않음)
    assert.equal((await handleKtlLogin(req({ loginId: 'E1', password: 'p' }, { headers: { origin: 'http://evil.example' } }), deps({ env }))).status, 403)
  })

  it('IP는 소켓 주소(preload 헤더)로만 — X-Forwarded-For를 바꿔도 IP 버킷을 우회하지 못한다', async () => {
    const up = upstream(REJECT())
    const prod = { ...DEV, NODE_ENV: 'production' }
    let last: AuthResult | null = null
    for (let i = 0; i < 31; i++) {
      last = await handleKtlLogin(
        req({ loginId: `ip-user-${i}`, password: 'x' }, { headers: { [PEER_ADDR_HEADER]: '203.0.113.9', 'x-forwarded-for': `10.0.0.${i}` } }),
        deps({ verifyCredentials: up.fn, env: prod, hookInstalled: true }),
      )
    }
    assert.equal(last!.status, 429)
    assert.equal(up.calls.length, 30)
  })
})

describe('POST /api/auth/ktl/otp — Google OTP', () => {
  const pending = (id = 'E1001') => signPendingToken(id)

  it('pending 쿠키 없이(또는 다른 사번으로) 호출하면 401 — 그룹웨어 OTP 검증을 호출하지 않는다', async () => {
    const up = upstream(OK)
    assert.equal((await handleKtlOtp(req({ loginId: 'E1001', otp: '123456' }), deps({ verifyOtp: up.fn }))).status, 401)
    const c = { [PENDING_COOKIE]: await pending('E1001') }
    assert.equal((await handleKtlOtp(req({ loginId: 'E9999', otp: '123456' }, { cookies: c }), deps({ verifyOtp: up.fn }))).status, 401)
    assert.equal((await handleKtlOtp(req({ loginId: 'E1001', otp: '123456' }, { cookies: { [PENDING_COOKIE]: 'forged.token.x' } }), deps({ verifyOtp: up.fn }))).status, 401)
    assert.equal(up.calls.length, 0)
  })

  it('성공 → 계정 연결 후 wbs_session(7일, Path=/) 발급 + pending 삭제, 사번 대소문자 무시', async () => {
    const up = upstream(OK)
    const seen: string[] = []
    const r = await handleKtlOtp(req({ loginId: 'e1001', otp: '123456' }, { cookies: { [PENDING_COOKIE]: await pending('E1001') } }), deps({
      verifyOtp: up.fn,
      resolveUser: async (id) => (seen.push(id), { kind: 'session', userId: 'user-77', created: true }),
    }))
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: true, redirectUrl: '/' })
    assert.deepEqual(up.calls, [['E1001', '123456']])
    assert.deepEqual(seen, ['E1001'])
    const s = cookieOf(r, SESSION_COOKIE_NAME)!
    assert.deepEqual({ path: s.path, maxAge: s.maxAge, httpOnly: s.httpOnly, sameSite: s.sameSite }, { path: '/', maxAge: SESSION_TTL_SECONDS, httpOnly: true, sameSite: 'lax' })
    assert.deepEqual(await verifySessionToken(s.value), { userId: 'user-77' })
    const p = cookieOf(r, PENDING_COOKIE)!
    assert.deepEqual([p.value, p.maxAge, p.path], ['', 0, '/api/auth'])
  })

  it('OTP 거부는 고정 문구 401, 연결 실패 503, 비활성 계정 403(세션 없음)', async () => {
    const c = { [PENDING_COOKIE]: await pending() }
    const a = await handleKtlOtp(req({ loginId: 'E1001', otp: '000000' }, { cookies: c }), deps({ verifyOtp: upstream(REJECT('OTP 시간 불일치')).fn }))
    assert.deepEqual([a.status, a.body], [401, { error: OTP_REJECTED_MESSAGE }])
    assert.equal((await handleKtlOtp(req({ loginId: 'E1001', otp: '000000' }, { cookies: c }), deps({ verifyOtp: upstream(DOWN).fn }))).status, 503)
    const d = await handleKtlOtp(req({ loginId: 'E1001', otp: '123456' }, { cookies: c }), deps({ verifyOtp: upstream(OK).fn, resolveUser: async () => ({ kind: 'disabled', message: '비활성화된 계정입니다. 관리자에게 문의하세요.' }) }))
    assert.equal(d.status, 403)
    assert.equal(cookieOf(d, SESSION_COOKIE_NAME), undefined)
  })

  it('5회 틀리면 6번째는 429 + pending 쿠키 삭제, 그룹웨어 호출 없음', async () => {
    const c = { [PENDING_COOKIE]: await pending('E5005') }
    const up = upstream(REJECT())
    for (let i = 0; i < 5; i++) assert.equal((await handleKtlOtp(req({ loginId: 'E5005', otp: '111111' }, { cookies: c }), deps({ verifyOtp: up.fn }))).status, 401)
    const r = await handleKtlOtp(req({ loginId: 'E5005', otp: '111111' }, { cookies: c }), deps({ verifyOtp: up.fn }))
    assert.equal(r.status, 429)
    assert.equal(up.calls.length, 5)
    const p = cookieOf(r, PENDING_COOKIE)!
    assert.deepEqual([p.value, p.maxAge, p.path], ['', 0, '/api/auth'])
  })

  it('혼잡(같은 사번 잠금 경합·게이트 꽉 참) 429에서는 pending 쿠키를 지우지 않는다', async () => {
    const c = { [PENDING_COOKIE]: await pending('E6006') }
    // 게이트를 0자리로 만들어 항상 busy
    const closed = { db: new ConcurrencyGate({ concurrency: 0, maxQueue: 0, maxWaitMs: 1, maxPerIp: 1 }), upstream: new ConcurrencyGate({ concurrency: 0, maxQueue: 0, maxWaitMs: 1, maxPerIp: 1 }) }
    const up = upstream(OK)
    const r = await handleKtlOtp(req({ loginId: 'E6006', otp: '123456' }, { cookies: c }), deps({ verifyOtp: up.fn, gates: closed }))
    assert.equal(r.status, 429)
    assert.equal(cookieOf(r, PENDING_COOKIE), undefined)
    assert.equal(up.calls.length, 0)
  })

  it('동시에 30건을 쏴도 OTP 검증은 5회 이하', async () => {
    const c = { [PENDING_COOKIE]: await pending('E7007') }
    const up = upstream(REJECT(), 20)
    const d = deps({ verifyOtp: up.fn })
    await Promise.all(Array.from({ length: 30 }, () => handleKtlOtp(req({ loginId: 'E7007', otp: '111111' }, { cookies: c }), d)))
    assert.ok(up.calls.length >= 1 && up.calls.length <= 5, String(up.calls.length))
  })
})

describe('POST /api/auth/login — 이메일·비밀번호(같은 수준의 한도)', () => {
  let users: Map<string, PasswordUserRow>
  let compares = 0
  before(async () => {
    const h = await hashPassword('Correct-1')
    const row = (id: string, email: string, o: Partial<PasswordUserRow> = {}): [string, PasswordUserRow] =>
      [email, { id, email, isActive: true, passwordHash: h, employeeNo: null, systemRole: 'USER', ...o }]
    users = new Map([
      row('u-hong', 'hong@example.com'),
      row('u-gone', 'gone@example.com', { isActive: false }),
      row('u-ktl', '20190001@ktl.re.kr', { passwordHash: null, employeeNo: '20190001' }),
      // 사번이 연결됐는데 비밀번호가 남아 있는 계정(기존 @ktl.re.kr 계정 연결·관리자 재설정) — OTP 우회 차단 대상
      row('u-linked', '20190002@ktl.re.kr', { employeeNo: '20190002' }),
      // 시스템 관리자 예외 후보: 사번 있음/없음
      row('u-boss', 'boss@example.com', { systemRole: 'ADMIN', employeeNo: '20000001' }),
      row('u-root', 'root@example.com', { systemRole: 'ADMIN' }),
      // ADMIN이지만 ADMIN_EMAIL이 아닌 사번 연결 계정 → 거부
      row('u-admin2', 'admin2@example.com', { systemRole: 'ADMIN', employeeNo: '20000002' }),
    ])
  })
  const pdeps = (extra: Partial<AuthDeps> = {}) =>
    deps({
      findPasswordUser: async (email) => users.get(email) ?? null,
      verifyPassword: async (plain, hash) => {
        compares++
        const { verifyPassword } = await import('../src/lib/auth')
        return verifyPassword(plain, hash)
      },
      ...extra,
    })

  it('성공 → wbs_session 7일, 이메일 대소문자·전각·공백 무시', async () => {
    const r = await handlePasswordLogin(req({ email: ' HONG@Example.com ', password: 'Correct-1' }), pdeps())
    assert.equal(r.status, 200)
    assert.deepEqual(await verifySessionToken(cookieOf(r, SESSION_COOKIE_NAME)!.value), { userId: 'u-hong' })
    assert.equal(cookieOf(r, SESSION_COOKIE_NAME)!.maxAge, SESSION_TTL_SECONDS)
  })

  it('없는 계정·틀린 비밀번호·비활성(비밀번호 맞음)·비밀번호 없는 KTL 계정 → 모두 같은 401 고정 문구, 모두 bcrypt 비교를 거친다', async () => {
    compares = 0
    const cases = [
      { email: 'nobody@example.com', password: 'Correct-1' },
      { email: 'hong@example.com', password: 'wrong' },
      { email: 'gone@example.com', password: 'Correct-1' },
      { email: '20190001@ktl.re.kr', password: 'anything' },
    ]
    for (const c of cases) {
      const r = await handlePasswordLogin(req(c), pdeps())
      assert.deepEqual([r.status, r.body, r.cookies], [401, { error: PASSWORD_REJECTED_MESSAGE }, []], c.email)
    }
    assert.equal(compares, cases.length)
  })

  it('이메일당 3회 실패 후 4번째는 맞는 비밀번호여도 429(비밀번호 검증 안 함)', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await handlePasswordLogin(req({ email: 'hong@example.com', password: 'bad' }), pdeps())).status, 401)
    compares = 0
    const r = await handlePasswordLogin(req({ email: 'Hong@example.com', password: 'Correct-1' }), pdeps())
    assert.equal(r.status, 429)
    assert.equal(compares, 0)
    assert.equal(fake.sum('login-fail:password:id:hong@example.com|'), 3)
  })

  it('CSRF 415/403, IP 판정 불가 503 — 사용자 조회·비교 없음', async () => {
    compares = 0
    assert.equal((await handlePasswordLogin(req({ email: 'hong@example.com', password: 'Correct-1' }, { headers: { 'content-type': 'application/x-www-form-urlencoded' } }), pdeps())).status, 415)
    assert.equal((await handlePasswordLogin(req({ email: 'hong@example.com', password: 'Correct-1' }, { headers: { origin: 'http://evil.example' } }), pdeps())).status, 403)
    assert.equal(compares, 0)
  })

  it('결정 B·E: IP 판정 수단이 없거나 KTL 키가 없어도 이메일 로그인은 동작(IP 버킷만 건너뜀)', async () => {
    const r = await handlePasswordLogin(req({ email: 'hong@example.com', password: 'Correct-1' }), pdeps({ env: { NODE_ENV: 'production' }, hookInstalled: false }))
    assert.equal(r.status, 200)
  })

  it('소켓 상대가 TRUSTED_PROXY_CIDRS(tls-edge)이면 X-Forwarded-For 사용자 주소(공인)로 IP 버킷, 아니면 XFF 무시(소켓 주소 — 사설이라 IP 버킷 없음)', async () => {
    const env = { ...DEV, NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '10.20.30.40' }
    const via = (peer: string, xff: string) => req({ email: 'nobody@example.com', password: 'x' }, { headers: { [PEER_ADDR_HEADER]: peer, 'x-forwarded-for': xff } })
    await handlePasswordLogin(via('10.20.30.40', '198.51.100.7'), pdeps({ env, hookInstalled: true }))
    assert.equal(fake.sum('login-fail:password:ip:198.51.100.7|'), 1)
    await handlePasswordLogin(via('10.20.30.41', '198.51.100.8'), pdeps({ env, hookInstalled: true }))
    assert.equal(fake.sum('login-fail:password:ip:198.51.100.8|'), 0)
    assert.equal(fake.sum('login-fail:password:ip:10.20.30.41|'), 0)
    assert.equal(fake.sum('login-fail:password:ip:'), 1)
    // 신뢰 프록시인데 전달 헤더가 없으면 프록시 주소(사설)로 판정 → IP 버킷 없음
    await handlePasswordLogin(req({ email: 'nobody@example.com', password: 'x' }, { headers: { [PEER_ADDR_HEADER]: '10.20.30.40' } }), pdeps({ env, hookInstalled: true }))
    assert.equal(fake.sum('login-fail:password:ip:'), 1)
  })
  it('4차 결정 a: 신뢰 프록시 XFF로 같은 공인 주소의 표기 변형을 돌려 넣어도 IP 버킷 하나로 모여 31번째는 429', async () => {
    const env = { ...DEV, NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '10.20.30.40' }
    const variants = ['8.8.8.8', '::ffff:8.8.8.8', '::ffff:0808:0808', '0:0:0:0:0:ffff:808:808', '::FFFF:808:808', ' 8.8.8.8']
    const st: number[] = []
    for (let i = 0; i < 31; i++) {
      const r = await handlePasswordLogin(req({ email: `v${i}@example.com`, password: 'x' }, { headers: { [PEER_ADDR_HEADER]: '10.20.30.40', 'x-forwarded-for': variants[i % variants.length] } }), pdeps({ env, hookInstalled: true }))
      st.push(r.status)
    }
    assert.deepEqual(st.slice(0, 30), Array(30).fill(401))
    assert.equal(st[30], 429)
    assert.ok(warned.some((l) => l.includes('source=trusted-proxy-xff ip=8.8.8.8 ipLimits=on')), warned.join('\n')) // 로그도 같은 정규화 값
    assert.equal(fake.sum('login-fail:password:ip:8.8.8.8|'), 30)
    assert.equal(fake.sum('login-fail:password:ip:'), 30) // 변형별 키가 따로 생기지 않는다
  })
  it('4차 결정 a: IPv6 전체·압축·대문자 표기도 같은 키', async () => {
    const env = { ...DEV, NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '10.20.30.40' }
    for (const [i, v] of ['2001:DB8::7', '2001:0db8:0000:0000:0000:0000:0000:0007', '2001:db8:0:0:0:0:0:7'].entries()) {
      await handlePasswordLogin(req({ email: `w${i}@example.com`, password: 'x' }, { headers: { [PEER_ADDR_HEADER]: '10.20.30.40', 'x-forwarded-for': v } }), pdeps({ env, hookInstalled: true }))
    }
    assert.equal(fake.sum('login-fail:password:ip:2001:db8::7|'), 3)
    assert.equal(fake.sum('login-fail:password:ip:'), 3)
  })
  it('4차 결정 a: 신뢰 프록시가 해석할 수 없는 값(앞자리 0·범위 초과 옥텟 등)을 보내면 면제가 아니라 프록시 주소 키로 한도(31번째 429)', async () => {
    const env = { ...DEV, NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '10.20.30.40' }
    const bad = ['08.8.8.8', '1.2.3.256', '::ffff:08.8.8.8', 'garbage', '010.0.0.1']
    const st: number[] = []
    for (let i = 0; i < 31; i++) {
      const headers: Record<string, string> = { [PEER_ADDR_HEADER]: '10.20.30.40' }
      if (i % 2) headers['x-forwarded-for'] = bad[i % bad.length]
      else headers['x-real-ip'] = bad[i % bad.length]
      st.push((await handlePasswordLogin(req({ email: `b${i}@example.com`, password: 'x' }, { headers }), pdeps({ env, hookInstalled: true }))).status)
    }
    assert.deepEqual(st.slice(0, 30), Array(30).fill(401))
    assert.equal(st[30], 429)
    assert.ok(warned.some((l) => l.includes('source=trusted-proxy-badheader ip=10.20.30.40 ipLimits=on')), warned.join('\n'))
    assert.equal(fake.sum('login-fail:password:ip:10.20.30.40|'), 30)
    // 대조: 헤더가 아예 없으면(noheader) 프록시 주소(사설) → 면제(위 버킷이 늘지 않음, 401)
    const r = await handlePasswordLogin(req({ email: 'nohdr@example.com', password: 'x' }, { headers: { [PEER_ADDR_HEADER]: '10.20.30.40' } }), pdeps({ env, hookInstalled: true }))
    assert.equal(r.status, 401)
    assert.equal(fake.sum('login-fail:password:ip:10.20.30.40|'), 30)
  })
  it('429 로그 줄: 판정 주소·방식만 남고 사번·이메일은 남지 않는다', () => {
    const line = throttleLogLine('throttled', 'password', { ip: '198.51.100.7', source: 'trusted-proxy-xff', ipLimits: true })
    assert.match(line, /^\[auth\] 429 throttled scope=password source=trusted-proxy-xff ip=198\.51\.100\.7 ipLimits=on$/)
    assert.match(throttleLogLine('busy', 'ktl', { ip: '10.0.0.1', source: 'socket-private', ipLimits: false }), /source=socket-private ip=10\.0\.0\.1 ipLimits=off/)
    assert.match(throttleLogLine('throttled', 'otp', { ip: null, source: 'socket-unknown', ipLimits: false }), /source=socket-unknown ip=- ipLimits=off/)
    const src = readFileSync(join(process.cwd(), 'src/lib/auth-handlers.ts'), 'utf8')
    const at = src.indexOf('export function throttleLogLine')
    const body = src.slice(src.indexOf('{', at), src.indexOf('\n}', at))
    // 함수 본문은 info(주소·방식)·kind·scope만 쓴다
    assert.doesNotMatch(body, /loginId|email|employeeNo|tid|body\./)
  })

  describe('OTP 우회 차단 — 사번 연결 계정은 이메일 로그인 거부(시스템 관리자 예외 하나)', () => {
    const ADMIN_ENV = (email: string) => ({ ...DEV, ADMIN_EMAIL: email })

    it('사번 연결 계정의 **맞는** 비밀번호도 401 — 상태·본문·쿠키·bcrypt 비교 횟수·한도 계수가 틀린 비밀번호와 같다', async () => {
      compares = 0
      const right = await handlePasswordLogin(req({ email: '20190002@ktl.re.kr', password: 'Correct-1' }), pdeps())
      const c1 = compares
      const k1 = fake.sum('login-fail:password:id:20190002@ktl.re.kr|')
      fake.reset()
      compares = 0
      const wrong = await handlePasswordLogin(req({ email: '20190002@ktl.re.kr', password: 'wrong' }), pdeps())
      assert.deepEqual([right.status, right.body, right.cookies], [401, { error: PASSWORD_REJECTED_MESSAGE }, []])
      assert.deepEqual([right.status, right.body, right.cookies], [wrong.status, wrong.body, wrong.cookies])
      assert.equal(c1, 1)
      assert.equal(compares, 1)
      assert.equal(k1, 1)
      assert.equal(fake.sum('login-fail:password:id:20190002@ktl.re.kr|'), 1)
    })

    it('ADMIN_EMAIL 관리자(사번 있음·없음 둘 다)는 성공 — 비교는 정규화(대소문자·공백)', async () => {
      const a = await handlePasswordLogin(req({ email: 'boss@example.com', password: 'Correct-1' }), pdeps({ env: ADMIN_ENV(' Boss@Example.com ') }))
      assert.equal(a.status, 200)
      assert.deepEqual(await verifySessionToken(cookieOf(a, SESSION_COOKIE_NAME)!.value), { userId: 'u-boss' })
      const b = await handlePasswordLogin(req({ email: 'ROOT@example.com', password: 'Correct-1' }), pdeps({ env: ADMIN_ENV('root@example.com') }))
      assert.equal(b.status, 200)
    })

    it('ADMIN이지만 ADMIN_EMAIL이 아닌 사번 연결 계정은 거부, ADMIN_EMAIL이 비어 있으면 예외 없음', async () => {
      const r = await handlePasswordLogin(req({ email: 'admin2@example.com', password: 'Correct-1' }), pdeps({ env: ADMIN_ENV('boss@example.com') }))
      assert.deepEqual([r.status, r.body], [401, { error: PASSWORD_REJECTED_MESSAGE }])
      const n = await handlePasswordLogin(req({ email: 'boss@example.com', password: 'Correct-1' }), pdeps({ env: DEV }))
      assert.deepEqual([n.status, n.body], [401, { error: PASSWORD_REJECTED_MESSAGE }])
    })

    it('ADMIN_EMAIL 관리자도 30분 3회 실패 후 4번째는 맞는 비밀번호여도 429', async () => {
      const env = ADMIN_ENV('boss@example.com')
      for (let i = 0; i < 3; i++) assert.equal((await handlePasswordLogin(req({ email: 'boss@example.com', password: 'bad' }), pdeps({ env }))).status, 401)
      assert.equal((await handlePasswordLogin(req({ email: 'boss@example.com', password: 'Correct-1' }), pdeps({ env }))).status, 429)
    })

    // 30분 창을 지나며 실패를 쌓는다(같은 UTC 날 안). 각 창: 3회 실패 → 4번째 429.
    const cycles = async (email: string, env: Record<string, string>, n: number) => {
      const t0 = Date.parse('2026-12-27T01:00:00Z')
      const statuses: number[][] = []
      for (let c = 0; c < n; c++) {
        const now = new Date(t0 + c * 65 * 60_000) // 65분 간격 → 롤링 30분(직전 창 합산)도 지남
        fake.knobs.clock = () => now
        const row: number[] = []
        for (let i = 0; i < 4; i++) row.push((await handlePasswordLogin(req({ email, password: 'bad' }), pdeps({ env }))).status)
        statuses.push(row)
      }
      return statuses
    }

    it('관리자 예외 계정은 하루 한도(10회)가 없다: 창마다 4번째만 429, 하루 누적 12회 실패해도 다음 창에서 다시 401', async () => {
      const s = await cycles('boss@example.com', ADMIN_ENV('boss@example.com'), 5)
      assert.deepEqual(s, Array(5).fill([401, 401, 401, 429]))
      assert.equal(fake.sum('login-fail:password:id-day:'), 0)
      assert.equal(fake.sum('login-fail:password:id:boss@example.com|'), 15)
    })

    it('일반 계정(같은 env)은 기존대로 하루 10회에서 막힌다', async () => {
      const s = await cycles('hong@example.com', ADMIN_ENV('boss@example.com'), 4)
      assert.deepEqual(s.slice(0, 3), Array(3).fill([401, 401, 401, 429]))
      assert.deepEqual(s[3], [401, 429, 429, 429]) // 10번째 실패까지 401, 11번째부터 하루 한도
      assert.equal(fake.sum('login-fail:password:id-day:hong@example.com|'), 10)
    })
  })
})
