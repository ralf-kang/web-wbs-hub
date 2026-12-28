/**
 * 로그인 라우트 처리 본문(src/lib/auth-handlers.ts) — 가짜 DB·가짜 그룹웨어로 라우트 수준 동작을 고정한다.
 * 근거(원본 시험): work-library bf38b8d tests/unauth-exposure.test.ts「POST /api/auth/login」「POST /api/auth/otp」→ node:test.
 * 실제 그룹웨어를 호출하지 않는다(verifyCredentials·verifyOtp 주입).
 */
import { before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { hashPassword } from '../src/lib/auth'
import { handleKtlLogin, handleKtlOtp, handlePasswordLogin, type AuthDeps, type AuthRequest, type AuthResult, type PasswordUserRow } from '../src/lib/auth-handlers'
import { KTL_REJECTED_MESSAGE, OTP_REJECTED_MESSAGE, PASSWORD_REJECTED_MESSAGE } from '../src/lib/auth-messages'
import { PEER_ADDR_HEADER } from '../src/lib/client-ip'
import type { UpstreamResult } from '../src/lib/ktl'
import { PENDING_COOKIE, signPendingToken } from '../src/lib/ktl-pending'
import { ConcurrencyGate } from '../src/lib/login-gate'
import { LOGIN_GATE_OPTIONS } from '../src/lib/login-throttle'
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, verifySessionToken } from '../src/lib/session'
import { createFakeDb, ensureTestAuthSecret } from './helpers/fake-db'

const fake = createFakeDb()
const ORIGIN = 'http://127.0.0.1:3099'
const DEV = { NODE_ENV: 'development' }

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

  it('운영인데 IP 판정 수단(preload·TRUST_PROXY)이 없으면 503(fail closed) — 그룹웨어 미호출', async () => {
    const up = upstream(OK)
    const r = await handleKtlLogin(req({ loginId: 'E1', password: 'p' }), deps({ verifyCredentials: up.fn, env: { NODE_ENV: 'production' }, hookInstalled: false }))
    assert.equal(r.status, 503)
    assert.equal(up.calls.length, 0)
  })

  it('IP는 소켓 주소(preload 헤더)로만 — X-Forwarded-For를 바꿔도 IP 버킷을 우회하지 못한다', async () => {
    const up = upstream(REJECT())
    const prod = { NODE_ENV: 'production' }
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
    users = new Map([
      ['hong@example.com', { id: 'u-hong', isActive: true, passwordHash: await hashPassword('Correct-1') }],
      ['gone@example.com', { id: 'u-gone', isActive: false, passwordHash: await hashPassword('Correct-1') }],
      ['20190001@ktl.re.kr', { id: 'u-ktl', isActive: true, passwordHash: null }],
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
    assert.equal((await handlePasswordLogin(req({ email: 'hong@example.com', password: 'Correct-1' }), pdeps({ env: { NODE_ENV: 'production' }, hookInstalled: false }))).status, 503)
    assert.equal(compares, 0)
  })
})
