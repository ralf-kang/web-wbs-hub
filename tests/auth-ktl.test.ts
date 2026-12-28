/**
 * KTL 그룹웨어 2단계 로그인 이식 검증 — 실제 그룹웨어·DB에 연결하지 않는다(fetch·db 가짜).
 * 근거(원본 시험): work-library bf38b8d tests/{auth-ktl,login-email-format}.test.ts (vitest) → node:test.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  UPSTREAM_TIMEOUT_MS,
  classifyUpstream,
  deriveKey16,
  encryptField,
  getAesKeyString,
  getKtlBaseUrl,
  isSuccessBody,
  verifyCredentials,
  verifyOtp,
} from '../src/lib/ktl'
import { PENDING_COOKIE, PENDING_COOKIE_PATH, PENDING_TTL_SECONDS, matchPendingLoginId, signPendingToken, verifyPendingToken } from '../src/lib/ktl-pending'
import {
  KTL_CONFLICT_MESSAGE,
  KTL_DISABLED_MESSAGE,
  isKtlProtectedAccount,
  KTL_INVALID_EMAIL_MESSAGE,
  isKtlReservedEmail,
  normalizeEmployeeNo,
  resolveKtlUser,
  type KtlClaimWhere,
  type KtlUserDb,
  type KtlUserRow,
} from '../src/lib/ktl-user'
import { normalizeEmail } from '../src/lib/email'
import { checkJsonSameOrigin } from '../src/lib/request-guard'
import { classifyResponseFailure, classifyTransportError, logUpstreamFailure } from '../src/lib/ktl-diag'
import { safeNextPath } from '../src/lib/next-path'
import { signSessionToken, verifySessionToken } from '../src/lib/session'
import { withEnv } from './helpers/fake-db'

const root = path.resolve(__dirname, '..', '..')
const TEST_KEY = 'unit-test-dummy-key-not-real-0123' // 더미 키(운영 키와 무관), 16바이트 초과 → 절단 확인
const savedFetch = globalThis.fetch

function fakeFetch(status: number, body: string) {
  const calls: { url: string; init: RequestInit }[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(body, { status })
  }) as typeof fetch
  return calls
}

afterEach(() => {
  globalThis.fetch = savedFetch
})

describe('KTL 그룹웨어 클라이언트(src/lib/ktl.ts = 원본과 같은 코드)', () => {
  it('머리 주석·[wbs-diag] 표시 줄을 뺀 본문이 원본(work-library bf38b8d src/lib/auth/ktl.ts, LF 기준)의 SHA-256과 같다', () => {
    // 원본 해시 고정: git -C projects/work-library show bf38b8d:src/lib/auth/ktl.ts | tr -d '\r' | sha256sum
    const ORIGINAL_SHA256 = 'f9ed54be0dd48797f276dc0cd57682a5a351832d7b4a4eec3bec210be8c447f1'
    const mine = fs.readFileSync(path.join(root, 'src/lib/ktl.ts'), 'utf8').replace(/\r\n/g, '\n')
    const start = mine.indexOf("import { createCipheriv } from 'node:crypto'")
    assert.ok(start >= 0)
    // 결정 F: `// [wbs-diag]` 표시 줄만 추가·변경 허용 — 추가 줄은 걷어 내고, 바꾼 catch 줄은 원본 `} catch {`로 되돌려 대조한다.
    const body = mine
      .slice(start)
      .split('\n')
      .flatMap((l) => (/\/\/ \[wbs-diag\] 원본: `(.*)`$/.test(l) ? [l.replace(/^(\s*).*\/\/ \[wbs-diag\] 원본: `(.*)`$/, '$1$2')] : l.includes('// [wbs-diag]') ? [] : [l]))
      .join('\n')
    assert.equal(createHash('sha256').update(body).digest('hex'), ORIGINAL_SHA256)
    assert.equal(mine.split('\n').filter((l) => l.includes('// [wbs-diag]')).length, 6) // 표시 줄 수 고정(몰래 늘지 않게)
    assert.match(body, /export function classifyUpstream\(status: number, text: string\): 'ok' \| 'rejected' \| 'unreachable'/)
    assert.doesNotMatch(body, /isKtlConfigured/)
    assert.equal(UPSTREAM_TIMEOUT_MS, 10_000)
  })

  it('deriveKey16: UTF-8 앞 16바이트(부족하면 0 패딩), AES-128-CBC key=iv 왕복', () => {
    assert.equal(deriveKey16(TEST_KEY).toString('utf8'), TEST_KEY.slice(0, 16))
    assert.deepEqual([...deriveKey16('ab')], [97, 98, ...Array(14).fill(0)])
    const ct = encryptField('test_password_1234', TEST_KEY)
    const key = deriveKey16(TEST_KEY)
    const d = createDecipheriv('aes-128-cbc', key, key)
    assert.equal(Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8'), 'test_password_1234')
  })

  it('isSuccessBody: Success가 true 또는 "true"(trim·대소문자 무시)일 때만', () => {
    for (const b of [{ Success: true }, { Success: 'true' }, { Success: 'True ' }, { Success: '\ttrue\n', Results: [] }]) assert.equal(isSuccessBody(b), true, JSON.stringify(b))
    for (const b of [
      { Success: 'false', Results: [] }, { Success: false }, { Success: 1 }, { Success: '1' }, { Success: 'ok' }, { Success: 'y' },
      { Success: '' }, { Success: null }, {}, { success: 'true' }, { ok: 1 }, { data: { Success: true } }, [{ Success: true }], 'true', true, null,
    ]) assert.equal(isSuccessBody(b), false, JSON.stringify(b))
  })

  it('응답 3분류: 2xx+성공=ok, 2xx JSON 객체+비성공=rejected, 나머지=unreachable', () => {
    assert.equal(classifyUpstream(200, '{"Success":"false","Results":[]}'), 'rejected')
    assert.equal(classifyUpstream(200, '{}'), 'rejected')
    assert.equal(classifyUpstream(200, '{"Success":"true"}'), 'ok')
    for (const [s, t] of [[502, '<html>Bad Gateway</html>'], [503, '{"Success":"false"}'], [500, ''], [403, '<html/>'], [404, '{"Success":"false"}'], [200, '<html>maintenance</html>'], [200, ''], [200, '[]'], [200, '"false"'], [301, '']] as const) {
      assert.equal(classifyUpstream(s, t), 'unreachable', `${s} ${t}`)
    }
  })

  it('verifyCredentials/verifyOtp: 요청 형식(POST 암호화 sId/sPwd, GET 헤더 loginid/pincode)과 3분류 결과', async () => {
    const restore = withEnv({ KTL_AUTH_AES_KEY: TEST_KEY, KTL_AUTH_BASE_URL: 'https://groupware.invalid/' })
    try {
      assert.equal(getKtlBaseUrl(), 'https://groupware.invalid')
      let calls = fakeFetch(200, '{"Success":"true"}')
      assert.deepEqual(await verifyCredentials(' E1001 ', 'pw'), { ok: true })
      assert.equal(calls[0].url, 'https://groupware.invalid/labview/api/authenticationuser')
      assert.equal(calls[0].init.method, 'POST')
      const sent = JSON.parse(String(calls[0].init.body))
      assert.equal(sent.sId, encryptField('E1001', TEST_KEY)) // 사번은 trim만 해서 보낸다(대소문자 그대로)
      assert.equal(sent.sPwd, encryptField('pw', TEST_KEY))
      assert.deepEqual(await verifyOtp('E1001', '123456'), { ok: true })
      assert.equal(calls[1].url, 'https://groupware.invalid/labview/api/googleotp')
      const h = calls[1].init.headers as Record<string, string>
      assert.equal(h.loginid, 'E1001')
      assert.equal(h.pincode, '123456')

      calls = fakeFetch(200, '{"Success":"false","Results":[]}')
      assert.equal((await verifyCredentials('E1001', 'pw') as { kind: string }).kind, 'rejected')
      fakeFetch(502, '<html>502</html>')
      assert.deepEqual(await verifyCredentials('E1001', 'pw'), { ok: false, kind: 'unreachable', message: '인증 서버에 연결할 수 없습니다.' })
      globalThis.fetch = (async () => { throw new Error('ECONNREFUSED') }) as typeof fetch
      assert.equal((await verifyOtp('E1001', '123456') as { kind: string }).kind, 'unreachable')
    } finally {
      restore()
    }
  })

  it('KTL_AUTH_AES_KEY가 없으면 예외 — 그룹웨어를 호출하지 않는다(코드 기본 키 없음)', async () => {
    const restore = withEnv({ KTL_AUTH_AES_KEY: undefined })
    try {
      assert.throws(() => getAesKeyString(), /KTL_AUTH_AES_KEY/)
      process.env.KTL_AUTH_AES_KEY = '   '
      assert.throws(() => encryptField('x'), /KTL_AUTH_AES_KEY/)
      const calls = fakeFetch(200, '{"Success":"true"}')
      await assert.rejects(verifyCredentials('E1001', 'pw'), /KTL_AUTH_AES_KEY/)
      assert.equal(calls.length, 0)
    } finally {
      restore()
    }
  })
})

describe('pending 토큰(wbs_pending)', () => {
  it('쿠키 이름·경로·5분', () => {
    assert.equal(PENDING_COOKIE, 'wbs_pending')
    assert.equal(PENDING_COOKIE_PATH, '/api/auth')
    assert.equal(PENDING_TTL_SECONDS, 300)
  })

  it('AUTH_SECRET이 없거나 32바이트 미만이면 서명 불가(기본 키 대체 없음)', async () => {
    const restore = withEnv({ AUTH_SECRET: undefined })
    try {
      await assert.rejects(signPendingToken('x'), /not set/)
      assert.equal(await verifyPendingToken('a.b.c'), null)
      process.env.AUTH_SECRET = 'short'
      await assert.rejects(signPendingToken('x'), /too short/)
    } finally {
      restore()
    }
  })

  it('왕복·사번 대소문자/전각/공백 무시 일치, 다른 사번·위조·세션 토큰은 거부', async () => {
    const restore = withEnv({ AUTH_SECRET: randomBytes(32).toString('base64') })
    try {
      const t = await signPendingToken(' Emp01 ')
      assert.equal(await verifyPendingToken(t), 'Emp01')
      for (const id of ['emp01', 'EMP01', ' emp01', 'ＥＭＰ０１']) assert.equal(await matchPendingLoginId(t, id), 'Emp01', id)
      assert.equal(await matchPendingLoginId(t, 'emp02'), null)
      assert.equal(await matchPendingLoginId(undefined, 'emp01'), null)
      assert.equal(await matchPendingLoginId(t.slice(0, -2) + 'xx', 'emp01'), null)
      // 세션 토큰을 pending으로, pending 토큰을 세션으로 쓸 수 없다
      const session = await signSessionToken({ userId: 'u1' })
      assert.equal(await verifyPendingToken(session), null)
      assert.equal(await verifySessionToken(t), null)
    } finally {
      restore()
    }
  })
})

describe('CSRF 검사(checkJsonSameOrigin)', () => {
  const h = (o: Record<string, string>) => new Headers(o)
  it('JSON 아니면 415, Origin/Referer 없거나 다른 호스트면 403, 같으면 통과', () => {
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'text/plain', origin: 'http://a:1', host: 'a:1' }), {}), { ok: false, status: 415 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/x-www-form-urlencoded', origin: 'http://a:1', host: 'a:1' }), {}), { ok: false, status: 415 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', host: 'a:1' }), {}), { ok: false, status: 403 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', origin: 'http://evil:1', host: 'a:1' }), {}), { ok: false, status: 403 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', origin: 'http://a:2', host: 'a:1' }), {}), { ok: false, status: 403 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json; charset=utf-8', origin: 'http://a:1', host: 'a:1' }), {}), { ok: true })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', referer: 'http://a:1/login', host: 'a:1' }), {}), { ok: true })
    // x-forwarded-host는 TRUST_PROXY=1일 때만
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', origin: 'https://pub', host: 'in:3000', 'x-forwarded-host': 'pub' }), {}), { ok: false, status: 403 })
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': 'application/json', origin: 'https://pub', host: 'in:3000', 'x-forwarded-host': 'pub' }), { TRUST_PROXY: '1' }), { ok: true })
  })
  // 결정 C: Tanzu 두 입구. http 직접(NodePort :30508)과 https(tls-edge :31508 — Host를 그대로 넘기고 X-Forwarded-Proto: https 고정).
  // 비교는 host:port 그대로다(스킴은 비교하지 않음 — tls-edge 뒤의 앱은 http로 받으므로). 두 입구 모두 Origin의 port = Host의 port.
  it('결정 C: http 주소(:30508)와 https 주소(:31508, X-Forwarded-Proto https) 둘 다 통과, port가 엇갈리면 403', () => {
    const J = 'application/json'
    const viaHttp = { 'content-type': J, origin: 'http://wbs.example.internal:30508', host: 'wbs.example.internal:30508' }
    const viaHttps = { 'content-type': J, origin: 'https://wbs.example.internal:31508', host: 'wbs.example.internal:31508', 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '198.51.100.7' }
    for (const env of [{}, { NODE_ENV: 'production', TRUSTED_PROXY_CIDRS: '10.42.7.9' }]) {
      assert.deepEqual(checkJsonSameOrigin(h(viaHttp), env), { ok: true })
      assert.deepEqual(checkJsonSameOrigin(h(viaHttps), env), { ok: true })
      // 한쪽 입구의 화면에서 다른 쪽 port로 보낸 요청(또는 port 누락)은 다른 출처
      assert.deepEqual(checkJsonSameOrigin(h({ ...viaHttps, host: 'wbs.example.internal:30508' }), env), { ok: false, status: 403 })
      assert.deepEqual(checkJsonSameOrigin(h({ ...viaHttp, origin: 'http://wbs.example.internal:31508' }), env), { ok: false, status: 403 })
      assert.deepEqual(checkJsonSameOrigin(h({ ...viaHttps, origin: 'https://wbs.example.internal' }), env), { ok: false, status: 403 })
    }
    // Referer만 있는 경우도 같은 규칙
    assert.deepEqual(checkJsonSameOrigin(h({ 'content-type': J, referer: 'https://wbs.example.internal:31508/login', host: 'wbs.example.internal:31508', 'x-forwarded-proto': 'https' }), {}), { ok: true })
  })
})

describe('그룹웨어 연결 실패 원인 분류(결정 F, src/lib/ktl-diag.ts)', () => {
  const e = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, ...extra })
  const fetchFailed = (cause: unknown) => Object.assign(new TypeError('fetch failed'), { cause })
  it('DNS: ENOTFOUND·EAI_AGAIN(undici cause 사슬 안이어도)', () => {
    assert.deepEqual(classifyTransportError(fetchFailed(e('ENOTFOUND'))), { cause: 'dns', code: 'ENOTFOUND' })
    assert.deepEqual(classifyTransportError(fetchFailed(e('EAI_AGAIN'))), { cause: 'dns', code: 'EAI_AGAIN' })
  })
  it('TLS: CERT_*·UNABLE_TO_VERIFY_*·SELF_SIGNED·ERR_TLS_*', () => {
    for (const c of ['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER']) {
      assert.deepEqual(classifyTransportError(fetchFailed(e(c))), { cause: 'tls', code: c }, c)
    }
  })
  it('타임아웃: 우리 타이머 abort·AbortError·ETIMEDOUT·UND_ERR_CONNECT_TIMEOUT', () => {
    assert.equal(classifyTransportError(new Error('x'), true).cause, 'timeout')
    assert.equal(classifyTransportError(Object.assign(new Error('aborted'), { name: 'AbortError' })).cause, 'timeout')
    assert.deepEqual(classifyTransportError(fetchFailed(e('UND_ERR_CONNECT_TIMEOUT'))), { cause: 'timeout', code: 'UND_ERR_CONNECT_TIMEOUT' })
    assert.deepEqual(classifyTransportError(fetchFailed(e('ETIMEDOUT'))), { cause: 'timeout', code: 'ETIMEDOUT' })
  })
  it('그 밖의 전송 오류는 connect(ECONNREFUSED·코드 없음)', () => {
    assert.deepEqual(classifyTransportError(fetchFailed(e('ECONNREFUSED'))), { cause: 'connect', code: 'ECONNREFUSED' })
    assert.deepEqual(classifyTransportError('weird'), { cause: 'connect', code: null })
  })
  it('응답은 받았는데 unreachable: 2xx 아님 → http, 2xx인데 JSON 객체 아님 → parse', () => {
    for (const s of [500, 502, 503, 404, 301]) assert.equal(classifyResponseFailure(s), 'http')
    for (const s of [200, 204]) assert.equal(classifyResponseFailure(s), 'parse')
  })
  it('로그 한 줄: 원인·엔드포인트·상태·코드만(사번·비밀값 없음)', async () => {
    const lines: string[] = []
    const warn = console.warn
    console.warn = (m: string) => void lines.push(m)
    const restore = withEnv({ KTL_AUTH_AES_KEY: TEST_KEY, KTL_AUTH_BASE_URL: 'https://groupware.invalid/' })
    try {
      assert.equal(logUpstreamFailure('dns', 'https://groupware.invalid/labview/api/authenticationuser?x=1', { code: 'ENOTFOUND' }), '[ktl] 그룹웨어 연결 실패 cause=dns endpoint=authenticationuser code=ENOTFOUND')
      // 실제 경로: fetch가 DNS 오류로 실패 → 사용자 결과는 그대로 unreachable, 로그는 cause=dns
      globalThis.fetch = (async () => { throw fetchFailed(e('ENOTFOUND')) }) as typeof fetch
      assert.deepEqual(await verifyCredentials('E7777', 'secret-pw'), { ok: false, kind: 'unreachable', message: '인증 서버에 연결할 수 없습니다.' })
      fakeFetch(502, '<html>Bad Gateway</html>')
      assert.equal((await verifyOtp('E7777', '123456') as { kind: string }).kind, 'unreachable')
      fakeFetch(200, '<html>maintenance</html>')
      assert.equal((await verifyCredentials('E7777', 'secret-pw') as { kind: string }).kind, 'unreachable')
      fakeFetch(200, '{"Success":"false"}')
      assert.equal((await verifyCredentials('E7777', 'secret-pw') as { kind: string }).kind, 'rejected') // 거부는 로그 없음
    } finally {
      restore()
      console.warn = warn
    }
    assert.deepEqual(lines.slice(1), [
      '[ktl] 그룹웨어 연결 실패 cause=dns endpoint=authenticationuser code=ENOTFOUND',
      '[ktl] 그룹웨어 연결 실패 cause=http endpoint=googleotp status=502',
      '[ktl] 그룹웨어 연결 실패 cause=parse endpoint=authenticationuser status=200',
    ])
    for (const l of lines) assert.doesNotMatch(l, /E7777|e7777|secret-pw|123456|unit-test-dummy/)
  })
})

// ── 계정 연결(resolveKtlUser) — 중복 계정이 생기지 않음을 증명 ─────────────────────────
type Row = KtlUserRow & { name: string; passwordHash: string | null }

function fakeUsers(initial: Partial<Row>[] = [], opts: { raceOnCreate?: boolean; beforeClaim?: (users: Row[]) => void; claimZero?: number; claims?: KtlClaimWhere[] } = {}) {
  let zero = opts.claimZero ?? 0
  const users: Row[] = initial.map((u, i) => ({ id: `e${i + 1}`, isActive: true, employeeNo: null, email: '', name: '', passwordHash: 'h', systemRole: 'USER', ...u }))
  let raced = false
  const pick = (u: Row): KtlUserRow => ({ id: u.id, isActive: u.isActive, employeeNo: u.employeeNo, email: u.email, systemRole: u.systemRole })
  const unique = (field: 'email' | 'employeeNo', v: string | null, selfId?: string) => {
    if (v !== null && users.some((u) => u.id !== selfId && u[field] === v)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
  }
  const db: KtlUserDb = {
    user: {
      findUnique: async ({ where }) => {
        const u =
          'employeeNo' in where ? users.find((x) => x.employeeNo === where.employeeNo)
          : 'email' in where ? users.find((x) => x.email === where.email)
          : users.find((x) => x.id === where.id)
        return u ? pick(u) : null
      },
      // 조건부 연결(4차 결정 b): 조건(사번 null|같은 사번·USER·활성·ADMIN_EMAIL 아님)이 맞는 행만 쓰고 count를 돌려준다.
      updateMany: async ({ where, data }) => {
        opts.beforeClaim?.(users) // 조회 뒤 승격·비활성화 끼워 넣기
        opts.claims?.push(where)
        if (zero > 0) {
          zero--
          return { count: 0 } // 조건이 맞아도 0건(경쟁 흉내)
        }
        const u = users.find((x) => x.id === where.id)
        const ok = !!u && (u.employeeNo === null || u.employeeNo === where.OR[1].employeeNo) && u.systemRole === where.systemRole && u.isActive === where.isActive &&
          !(where.NOT && u.email === where.NOT.email) // 실제 SQL과 같은 정확 비교(email <> $n)
        if (!ok) return { count: 0 }
        unique('employeeNo', data.employeeNo, u!.id)
        u!.employeeNo = data.employeeNo
        return { count: 1 }
      },
      create: async ({ data }) => {
        // 동시 첫 로그인 흉내: 다른 요청이 먼저 같은 사번 계정을 만든 직후에 이 create가 도착한다.
        if (opts.raceOnCreate && !raced) {
          raced = true
          users.push({ id: 'racer', email: data.email, name: data.name, employeeNo: data.employeeNo, passwordHash: null, systemRole: 'USER', isActive: true })
        }
        unique('email', data.email)
        unique('employeeNo', data.employeeNo)
        const u: Row = { id: `u${users.length + 1}`, ...data, systemRole: data.systemRole }
        users.push(u)
        return pick(u)
      },
    },
  }
  return { db, users }
}

describe('resolveKtlUser — 관리자 계정 보호(3차 결정 7)', () => {
  it('사번으로 찾은 계정이 ADMIN이면 비활성과 같은 거부(403 문구), 연결 정보는 그대로', async () => {
    const { db, users } = fakeUsers([{ email: 'boss@example.com', employeeNo: '20000001', systemRole: 'ADMIN' }])
    assert.deepEqual(await resolveKtlUser(db, '20000001'), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    assert.equal(users.length, 1)
  })
  it('이메일(사번@ktl.re.kr)로 찾은 계정이 ADMIN이면 employeeNo를 채우지 않고 거부', async () => {
    const { db, users } = fakeUsers([{ email: '20000002@ktl.re.kr', systemRole: 'ADMIN' }])
    assert.deepEqual(await resolveKtlUser(db, '20000002'), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    assert.equal(users[0].employeeNo, null)
    assert.equal(users.length, 1)
  })
  it('email이 ADMIN_EMAIL(정규화 비교)인 계정은 USER여도 거부 — 사번·이메일 어느 경로로 찾든', async () => {
    const a = fakeUsers([{ email: '20000003@ktl.re.kr' }])
    assert.deepEqual(await resolveKtlUser(a.db, '20000003', { adminEmail: ' 20000003@KTL.re.kr ' }), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    assert.equal(a.users[0].employeeNo, null)
    const b = fakeUsers([{ email: 'root@example.com', employeeNo: '20000004' }])
    assert.deepEqual(await resolveKtlUser(b.db, '20000004', { adminEmail: 'root@example.com' }), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    // ADMIN_EMAIL이 다른 주소면 일반 계정은 그대로 로그인
    assert.deepEqual(await resolveKtlUser(b.db, '20000004', { adminEmail: 'other@example.com' }), { kind: 'session', userId: 'e1', created: false })
  })
  it('자동 생성 경로는 USER(해당 없음), isKtlProtectedAccount 판정', async () => {
    const { db, users } = fakeUsers()
    assert.equal((await resolveKtlUser(db, '20000005', { adminEmail: 'root@example.com' })).kind, 'session')
    assert.equal(users[0].systemRole, 'USER')
    assert.equal(isKtlProtectedAccount({ email: 'a@x.com', systemRole: 'ADMIN' }), true)
    assert.equal(isKtlProtectedAccount({ email: 'A@X.com', systemRole: 'USER' }, 'a@x.com'), true)
    assert.equal(isKtlProtectedAccount({ email: 'a@x.com', systemRole: 'USER' }, ''), false)
    assert.equal(isKtlProtectedAccount({ email: 'a@x.com', systemRole: 'USER' }, null), false)
  })
})

describe('resolveKtlUser — 조건부 연결·세션 직전 원자적 확인(4차 결정 b)', () => {
  const promote = (users: Row[]) => { users[0].systemRole = 'ADMIN' }
  it('조건부 쓰기의 where: id·사번 null|같은 사번·USER·활성·ADMIN_EMAIL 아님', async () => {
    const claims: KtlClaimWhere[] = []
    const { db } = fakeUsers([{ email: '20300001@ktl.re.kr' }], { claims })
    assert.deepEqual(await resolveKtlUser(db, '20300001', { adminEmail: ' Root@Example.com ' }), { kind: 'session', userId: 'e1', created: false })
    assert.deepEqual(claims[0], { id: 'e1', OR: [{ employeeNo: null }, { employeeNo: '20300001' }], systemRole: 'USER', isActive: true, NOT: { email: 'root@example.com' } })
    // 사번으로 이미 연결된 계정도 세션 직전에 같은 조건으로 확인한다
    assert.deepEqual(await resolveKtlUser(db, '20300001'), { kind: 'session', userId: 'e1', created: false })
    assert.equal(claims.length, 2)
    assert.equal(claims[1].NOT, undefined)
  })
  it('ADMIN_EMAIL 제외는 정확 비교 — _·%가 든 주소가 다른 일반 계정을 막지 않는다(4차 리뷰 1)', async () => {
    const { db, users } = fakeUsers([{ email: 'a1b2@ktl.re.kr' }, { email: 'a1_2@ktl.re.kr' }])
    assert.deepEqual(await resolveKtlUser(db, 'a1b2', { adminEmail: 'a1_2@ktl.re.kr' }), { kind: 'session', userId: 'e1', created: false })
    assert.equal(users[0].employeeNo, 'a1b2')
    assert.deepEqual(await resolveKtlUser(db, 'a1_2', { adminEmail: 'a1_2@ktl.re.kr' }), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    // 소스에 ILIKE로 바뀌는 대소문자 무시 비교가 남지 않는다
    assert.doesNotMatch(fs.readFileSync(path.join(process.cwd(), 'src/lib/ktl-user.ts'), 'utf8'), /mode:\s*'insensitive'/)
  })
  it('이메일 경로: 조회 뒤 ADMIN 승격이 끼어들면 연결하지 않고 403(같은 문구)', async () => {
    const { db, users } = fakeUsers([{ email: '20300002@ktl.re.kr' }], { beforeClaim: promote })
    assert.deepEqual(await resolveKtlUser(db, '20300002'), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    assert.equal(users[0].employeeNo, null)
  })
  it('이메일 경로: 조회 뒤 비활성화 → 403, 다른 사번 연결 → 기존 충돌 처리', async () => {
    const a = fakeUsers([{ email: '20300003@ktl.re.kr' }], { beforeClaim: (u) => { u[0].isActive = false } })
    assert.deepEqual(await resolveKtlUser(a.db, '20300003'), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    assert.equal(a.users[0].employeeNo, null)
    const b = fakeUsers([{ email: '20300004@ktl.re.kr' }], { beforeClaim: (u) => { u[0].employeeNo = 'someone' } })
    assert.deepEqual(await resolveKtlUser(b.db, '20300004'), { kind: 'invalid', message: KTL_CONFLICT_MESSAGE })
    assert.equal(b.users[0].employeeNo, 'someone')
  })
  it('사번 경로: 조회 뒤 ADMIN 승격·ADMIN_EMAIL 주소로 변경이 끼어들면 세션 없음(403)', async () => {
    const a = fakeUsers([{ email: 'x@example.com', employeeNo: '20300005' }], { beforeClaim: promote })
    assert.deepEqual(await resolveKtlUser(a.db, '20300005'), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
    const b = fakeUsers([{ email: 'x@example.com', employeeNo: '20300006' }], { beforeClaim: (u) => { u[0].email = 'root@example.com' } })
    assert.deepEqual(await resolveKtlUser(b.db, '20300006', { adminEmail: 'root@example.com' }), { kind: 'disabled', message: KTL_DISABLED_MESSAGE })
  })
  it('count 0인데 다시 보니 막을 이유가 없으면(경쟁이 풀림) 처음부터 한 번만 다시 — 두 번 연속이면 예외(세션 없음)', async () => {
    const a = fakeUsers([{ email: '20300007@ktl.re.kr' }], { claimZero: 1 })
    assert.deepEqual(await resolveKtlUser(a.db, '20300007'), { kind: 'session', userId: 'e1', created: false })
    assert.equal(a.users[0].employeeNo, '20300007')
    const b = fakeUsers([{ email: '20300008@ktl.re.kr' }], { claimZero: 2 })
    await assert.rejects(resolveKtlUser(b.db, '20300008'))
    assert.equal(b.users[0].employeeNo, null)
  })
})

describe('resolveKtlUser — 계정 연결 규칙(기준 §2)', () => {
  it('같은 사번 2회 로그인 → 계정 1개(두 번째는 employeeNo로 찾음)', async () => {
    const { db, users } = fakeUsers()
    const a = await resolveKtlUser(db, '20210001')
    const b = await resolveKtlUser(db, '20210001')
    assert.deepEqual(a, { kind: 'session', userId: 'u1', created: true })
    assert.deepEqual(b, { kind: 'session', userId: 'u1', created: false })
    assert.equal(users.length, 1)
    assert.deepEqual(
      { email: users[0].email, name: users[0].name, employeeNo: users[0].employeeNo, passwordHash: users[0].passwordHash, systemRole: users[0].systemRole, isActive: users[0].isActive },
      { email: '20210001@ktl.re.kr', name: '20210001', employeeNo: '20210001', passwordHash: null, systemRole: 'USER', isActive: true },
    )
  })

  it('대소문자·전각·공백 변형 입력 → 같은 계정 하나', async () => {
    const { db, users } = fakeUsers()
    const ids = ['Emp-001', 'emp-001', ' EMP-001 ', 'ＥＭＰ－００１', '\temp-001\n']
    const results = []
    for (const id of ids) results.push(await resolveKtlUser(db, id))
    assert.ok(results.every((r) => r.kind === 'session' && r.userId === 'u1'), JSON.stringify(results))
    assert.equal(users.length, 1)
    assert.equal(users[0].employeeNo, 'emp-001')
  })

  it('기존 이메일 계정(사번@ktl.re.kr)에 employeeNo를 채워 연결 → 재로그인도 같은 계정(새 계정 없음, 관리자 권한 유지·부여 없음)', async () => {
    const { db, users } = fakeUsers([{ email: '20190007@ktl.re.kr', name: '홍길동', passwordHash: 'bcrypt', systemRole: 'USER' }])
    assert.deepEqual(await resolveKtlUser(db, '20190007'), { kind: 'session', userId: 'e1', created: false })
    assert.equal(users[0].employeeNo, '20190007')
    assert.equal(users[0].name, '홍길동') // 이름을 사번으로 덮어쓰지 않는다
    assert.deepEqual(await resolveKtlUser(db, ' 20190007 '), { kind: 'session', userId: 'e1', created: false })
    assert.equal(users.length, 1)
  })

  it('이메일 계정에 이미 다른 사번이 연결돼 있으면 거부(덮어쓰기·새 계정 없음)', async () => {
    const { db, users } = fakeUsers([{ email: 'x1@ktl.re.kr', employeeNo: 'other' }])
    assert.deepEqual(await resolveKtlUser(db, 'x1'), { kind: 'invalid', message: KTL_CONFLICT_MESSAGE })
    assert.equal(users.length, 1)
    assert.equal(users[0].employeeNo, 'other')
  })

  it('비활성 계정은 disabled(employeeNo 일치·이메일 일치 모두), 연결도 하지 않는다', async () => {
    const a = fakeUsers([{ email: 'a@x.com', employeeNo: 'd1', isActive: false }])
    assert.equal((await resolveKtlUser(a.db, 'd1')).kind, 'disabled')
    const b = fakeUsers([{ email: 'd2@ktl.re.kr', isActive: false }])
    assert.equal((await resolveKtlUser(b.db, 'd2')).kind, 'disabled')
    assert.equal(b.users[0].employeeNo, null)
  })

  it('사번 형식이 아니면(@·공백·제어문자·빈 값·64자 초과) invalid, 새 주소 형식이 틀리면 생성하지 않음', async () => {
    const { db, users } = fakeUsers()
    for (const id of ['a@b', 'emp 01', 'emp\u000001', '   ', 'x'.repeat(65)]) assert.equal((await resolveKtlUser(db, id)).kind, 'invalid', JSON.stringify(id))
    for (const id of ['emp.', '.emp', 'a..b', '홍길동', 'a"b']) {
      assert.deepEqual(await resolveKtlUser(db, id), { kind: 'invalid', message: KTL_INVALID_EMAIL_MESSAGE }, id)
    }
    assert.equal(users.length, 0)
    assert.equal(normalizeEmployeeNo(' ＡＢ12 '), 'ab12')
  })

  it('동시 첫 로그인(unique 충돌 P2002) → 500 대신 먼저 생긴 계정으로 로그인, 계정 1개', async () => {
    const { db, users } = fakeUsers([], { raceOnCreate: true })
    assert.deepEqual(await resolveKtlUser(db, 'race01'), { kind: 'session', userId: 'racer', created: false })
    assert.equal(users.length, 1)
  })

  it('초대 가입에서 @ktl.re.kr 주소 선점 차단 판정', () => {
    assert.equal(isKtlReservedEmail(' 2019@KTL.RE.KR '), true)
    assert.equal(isKtlReservedEmail('a@example.com'), false)
  })

  it('normalizeEmail: NFKC·trim·소문자, 형식 오류 null', () => {
    assert.equal(normalizeEmail(' HONG@KTL.RE.KR '), 'hong@ktl.re.kr')
    assert.equal(normalizeEmail('ｈｏｎｇ@ｋｔｌ．ｒｅ．ｋｒ'), 'hong@ktl.re.kr')
    for (const e of ['a@ktl.re.kr.', 'a@b@c.d', 'a b@c.d', '홍@ktl.re.kr', '', 'a@ktl_re.kr']) assert.equal(normalizeEmail(e), null, e)
  })
})

describe('?next= 검사(safeNextPath) — 같은 출처 경로만', () => {
  it('허용', () => {
    for (const p of ['/', '/projects/abc', '/invite/tok_123?x=1#h', '/a/b/../c']) assert.equal(safeNextPath(p), p)
  })
  it('거부 → "/"', () => {
    for (const p of [
      '//evil.example', '/\\evil.example', '\\\\evil.example', '/a\\b', 'https://evil.example', 'evil.example', '',
      '/\t/evil.example', '/\n/evil.example', '/%0a', 'javascript:alert(1)', undefined, null, 123,
    ]) {
      const got = safeNextPath(p)
      if (p === '/%0a') assert.equal(got, '/%0a') // 인코딩된 문자는 경로로 남는다(같은 출처)
      else assert.equal(got, '/', JSON.stringify(p))
    }
    assert.equal(safeNextPath(['/x', '//y']), '/x')
  })
})
