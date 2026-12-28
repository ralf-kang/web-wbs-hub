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
  KTL_INVALID_EMAIL_MESSAGE,
  isKtlReservedEmail,
  normalizeEmployeeNo,
  resolveKtlUser,
  type KtlUserDb,
  type KtlUserRow,
} from '../src/lib/ktl-user'
import { normalizeEmail } from '../src/lib/email'
import { checkJsonSameOrigin } from '../src/lib/request-guard'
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
  it('머리 주석을 뺀 본문이 원본(work-library bf38b8d src/lib/auth/ktl.ts, LF 기준)의 SHA-256과 같다', () => {
    // 원본 해시 고정: git -C projects/work-library show bf38b8d:src/lib/auth/ktl.ts | tr -d '\r' | sha256sum
    const ORIGINAL_SHA256 = 'f9ed54be0dd48797f276dc0cd57682a5a351832d7b4a4eec3bec210be8c447f1'
    const mine = fs.readFileSync(path.join(root, 'src/lib/ktl.ts'), 'utf8').replace(/\r\n/g, '\n')
    const start = mine.indexOf("import { createCipheriv } from 'node:crypto'")
    assert.ok(start >= 0)
    const body = mine.slice(start)
    assert.equal(createHash('sha256').update(body).digest('hex'), ORIGINAL_SHA256)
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
})

// ── 계정 연결(resolveKtlUser) — 중복 계정이 생기지 않음을 증명 ─────────────────────────
type Row = KtlUserRow & { email: string; name: string; passwordHash: string | null; systemRole: string }

function fakeUsers(initial: Partial<Row>[] = [], opts: { raceOnCreate?: boolean } = {}) {
  const users: Row[] = initial.map((u, i) => ({ id: `e${i + 1}`, isActive: true, employeeNo: null, email: '', name: '', passwordHash: 'h', systemRole: 'USER', ...u }))
  let raced = false
  const pick = (u: Row): KtlUserRow => ({ id: u.id, isActive: u.isActive, employeeNo: u.employeeNo })
  const unique = (field: 'email' | 'employeeNo', v: string | null, selfId?: string) => {
    if (v !== null && users.some((u) => u.id !== selfId && u[field] === v)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
  }
  const db: KtlUserDb = {
    user: {
      findUnique: async ({ where }) => {
        const u = 'employeeNo' in where ? users.find((x) => x.employeeNo === where.employeeNo) : users.find((x) => x.email === where.email)
        return u ? pick(u) : null
      },
      update: async ({ where, data }) => {
        const u = users.find((x) => x.id === where.id)!
        unique('employeeNo', data.employeeNo, u.id)
        u.employeeNo = data.employeeNo
        return pick(u)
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
