/**
 * 고정 비밀번호·고정 OTP·개발 우회 경로가 없음을 소스 검색으로 고정한다(기준 §7-18, §6.3-15).
 * 근거(원본 시험): work-library bf38b8d tests/auth-bypass-removed.test.ts → node:test(이 서비스에 없는 LDAP 부분 제외).
 * 공개(무인증) API 목록도 고정한다(원본 unauth-exposure 해당분) — 새 무인증 경로가 생기면 이 시험이 깨진다.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { verifyCredentials, verifyOtp } from '../src/lib/ktl'
import { withEnv } from './helpers/fake-db'

const root = path.resolve(__dirname, '..', '..')
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')
const walk = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]))
const srcFiles = walk('src').filter((f) => /\.(ts|tsx)$/.test(f))
const savedFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = savedFetch
})

describe('인증 우회 없음', () => {
  it('소스에 고정 OTP·고정 비밀번호·AUTH_MODE/ENABLE_DEV_LOGIN 분기·범용 이메일 OTP·최고관리자 코드 경로가 없다', () => {
    for (const f of srcFiles) {
      const s = read(f)
      assert.doesNotMatch(s, /777888|AUTH_MODE|ENABLE_DEV_LOGIN|ENABLE_EMAIL_OTP_LOGIN|admin-code|SUPER_ADMIN_EMAIL/, f)
      assert.doesNotMatch(s, /(trimmedPin|pincode|otp|code)\s*===\s*['"]\d{4,8}['"]/i, f)
      assert.doesNotMatch(s, /password\s*===\s*['"][^'"]+['"]/i, f)
      assert.doesNotMatch(s, /dev-only|insecure-auth-secret/, f)
    }
    // 앱이 만드는 인증번호 경로(send-code/verify-code/super)가 없다
    const authRoutes = walk('src/app/api/auth').filter((f) => f.endsWith('route.ts')).sort()
    assert.deepEqual(authRoutes, [
      'src/app/api/auth/ktl/login/route.ts',
      'src/app/api/auth/ktl/otp/route.ts',
      'src/app/api/auth/login/route.ts',
      'src/app/api/auth/logout/route.ts',
      'src/app/api/auth/me/route.ts',
    ])
  })

  it('AUTH_MODE·ENABLE_DEV_LOGIN을 켜도 고정 비밀번호/OTP는 통과하지 않고 그룹웨어 검증으로 간다', async () => {
    const restore = withEnv({ AUTH_MODE: 'DISABLED', ENABLE_DEV_LOGIN: '1', NODE_ENV: 'development', KTL_AUTH_AES_KEY: 'unit-test-dummy-key' })
    let calls = 0
    globalThis.fetch = (async () => (calls++, new Response(JSON.stringify({ Success: false, Message: 'no' }), { status: 200 }))) as typeof fetch
    try {
      for (const pw of ['test', 'dev', 'admin']) assert.equal((await verifyCredentials('someone', pw)).ok, false)
      for (const pin of ['123456', '000000']) assert.equal((await verifyOtp('someone', pin)).ok, false)
      assert.equal(calls, 5)
    } finally {
      restore()
    }
  })

  it('시드 관리자 비밀번호는 env(ADMIN_PASSWORD) 필수 — 코드 기본 비밀번호 없음(최초 1회 시드용)', () => {
    const seed = read('prisma/seed.ts')
    assert.match(seed, /const password = process\.env\.ADMIN_PASSWORD\s*\n\s*if \(!password\)/)
    assert.match(seed, /if \(count > 0\)/) // 사용자가 있으면 건너뜀
  })
})

describe('무인증 API 목록(proxy 공개 경로) 고정', () => {
  it('proxy 공개 경로는 로그인·초대·헬스·버전뿐', () => {
    const m = /const PUBLIC_PATHS = \[([^\]]*)\]/.exec(read('src/proxy.ts'))
    assert.ok(m)
    const list = [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort()
    assert.deepEqual(list, ['/api/auth', '/api/health', '/api/invites', '/api/version', '/invite', '/login'])
  })

  it('공개 경로 밖 API 라우트는 첫 await가 require* 가드(본문 파싱·DB 조회보다 앞)', () => {
    const publicApi = new Set(['src/app/api/auth/ktl/login/route.ts', 'src/app/api/auth/ktl/otp/route.ts', 'src/app/api/auth/login/route.ts', 'src/app/api/auth/logout/route.ts', 'src/app/api/health/route.ts', 'src/app/api/version/route.ts', 'src/app/api/invites/[token]/route.ts'])
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    // 기존 코드 예외(이번 범위 밖, 보고에 기록): 첨부 다운로드는 참조의 projectId를 알아야 가드를 부를 수 있어 조회가 먼저다.
    // proxy가 세션을 요구하므로 비로그인 접근은 막히고, 데이터는 requireProjectRole 통과 뒤에만 돌려준다.
    const knownLookupFirst = new Set(['src/app/api/uploads/[refId]/route.ts'])
    let checked = 0
    for (const f of walk('src/app/api').filter((x) => x.endsWith('route.ts') && !publicApi.has(x))) {
      if (knownLookupFirst.has(f)) {
        assert.match(read(f), /await requireProjectRole\(ref\.projectId/, f)
        continue
      }
      const chunks = strip(read(f)).split(/export\s+async\s+function\s+/).slice(1)
      for (const c of chunks) {
        const name = c.match(/^(\w+)/)![1]
        const callees = [...c.matchAll(/await\s+\(?\s*([A-Za-z_$][\w$.]*)/g)].map((x) => x[1]).filter((x) => x !== 'context.params' && x !== 'params')
        assert.match(callees[0] ?? '', /^require[A-Z]\w*$/, `${f} ${name}: 첫 await=${callees[0]}`)
        checked++
      }
    }
    assert.ok(checked >= 10, String(checked))
  })
})
