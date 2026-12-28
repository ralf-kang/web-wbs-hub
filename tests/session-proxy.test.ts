/**
 * 세션(jose)·Edge 프록시·가드 규칙.
 * 근거(원본 시험): work-library bf38b8d tests/session-proxy.test.ts → node:test. 차이: 쿠키 wbs_session, 클레임 키 userId.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SignJWT, decodeJwt } from 'jose'
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, signSessionToken, verifySessionToken } from '../src/lib/session'
import { ensureTestAuthSecret, withEnv } from './helpers/fake-db'

const root = path.resolve(__dirname, '..', '..')
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

describe('세션 토큰', () => {
  before(() => ensureTestAuthSecret())

  it('쿠키 이름 wbs_session, 유효기간 7일(JWT exp = 쿠키 maxAge)', async () => {
    assert.equal(SESSION_COOKIE_NAME, 'wbs_session')
    assert.equal(SESSION_TTL_SECONDS, 7 * 86400)
    const claims = decodeJwt(await signSessionToken({ userId: 'u' }))
    assert.equal((claims.exp as number) - (claims.iat as number), SESSION_TTL_SECONDS)
  })

  it('토큰에는 사용자 ID(userId)만(역할·활성 여부 없음)', async () => {
    const token = await signSessionToken({ userId: 'user-1' })
    assert.deepEqual(Object.keys(decodeJwt(token)).sort(), ['exp', 'iat', 'userId'])
    assert.deepEqual(await verifySessionToken(token), { userId: 'user-1' })
  })

  it('다른 키·변조·만료·userId 없는 토큰은 거부', async () => {
    const other = await new SignJWT({ userId: 'x' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode('other-secret-other-secret-other-secret'))
    assert.equal(await verifySessionToken(other), null)
    const good = await signSessionToken({ userId: 'u' })
    assert.equal(await verifySessionToken(good.slice(0, -2) + 'xx'), null)
    const key = new TextEncoder().encode(process.env.AUTH_SECRET!)
    const expired = await new SignJWT({ userId: 'x' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime(Math.floor(Date.now() / 1000) - 10).sign(key)
    assert.equal(await verifySessionToken(expired), null)
    const noUid = await new SignJWT({ typ: 'pending', sub: 'emp' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(key)
    assert.equal(await verifySessionToken(noUid), null)
  })

  it('AUTH_SECRET 미설정·32바이트 미만이면 서명·검증 모두 throw(개발 기본 키 없음)', async () => {
    const restore = withEnv({ AUTH_SECRET: 'short-secret', NODE_ENV: 'development' })
    try {
      await assert.rejects(signSessionToken({ userId: 'u' }), /too short/)
      await assert.rejects(verifySessionToken('a.b.c'), /too short/)
      delete process.env.AUTH_SECRET
      await assert.rejects(signSessionToken({ userId: 'u' }), /not set/)
    } finally {
      restore()
    }
    // 소스에 개발용 기본 키 문자열이 남아 있지 않다
    for (const f of ['src/lib/session.ts', 'src/lib/auth.ts', 'src/lib/ktl-pending.ts']) assert.doesNotMatch(read(f), /dev-only|insecure-auth-secret/, f)
  })
})

describe('Edge 프록시·가드(소스 검사)', () => {
  it('proxy.ts·session.ts·ktl-pending.ts는 Node 전용 모듈(prisma·bcrypt·node:*)을 import하지 않는다', () => {
    const imports = (src: string) => [...stripComments(src).matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    assert.deepEqual([...new Set(imports(read('src/proxy.ts')))].sort(), ['@/lib/session', 'next/server'])
    assert.deepEqual(imports(read('src/lib/session.ts')), ['jose'])
    assert.deepEqual(imports(read('src/lib/ktl-pending.ts')).sort(), ['./session', 'jose'])
  })

  it('가드는 매 요청 DB에서 사용자를 다시 읽고 isActive=false면 무효(토큰의 역할을 믿지 않음)', () => {
    const g = stripComments(read('src/server/auth-guard.ts'))
    const body = g.slice(g.indexOf('export async function getCurrentUser'), g.indexOf('export async function requireUser'))
    assert.match(body, /verifySessionToken\(rawToken\)/)
    assert.match(body, /prisma\.user\.findUnique\(\{\s*where: \{ id: session\.userId \}/)
    assert.match(body, /if \(!user \|\| !user\.isActive\) return null/)
    assert.match(g, /export async function requireUser[\s\S]*?await getCurrentUser\(\)/)
  })

  it('세션 쿠키를 발급하는 모든 곳이 SESSION_TTL_SECONDS(7일)를 쓴다(하드코딩 14일 없음)', () => {
    const files = ['src/lib/auth-handlers.ts', 'src/app/api/invites/[token]/route.ts']
    for (const f of files) assert.match(read(f), /SESSION_TTL_SECONDS/, f)
    const walk = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]))
    for (const f of walk('src').filter((x) => /\.(ts|tsx)$/.test(x))) assert.doesNotMatch(read(f), /60 \* 60 \* 24 \* 14/, f)
  })

  it('로그아웃은 wbs_session과 wbs_pending(Path=/api/auth)을 모두 지운다', () => {
    const s = read('src/app/api/auth/logout/route.ts')
    assert.match(s, /SESSION_COOKIE_NAME, '', \{ \.\.\.base, path: '\/' \}/)
    assert.match(s, /PENDING_COOKIE, '', \{ \.\.\.base, path: PENDING_COOKIE_PATH \}/)
    assert.match(s, /maxAge: 0/)
  })
})
