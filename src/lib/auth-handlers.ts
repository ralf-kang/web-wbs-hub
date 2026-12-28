/**
 * 무인증 로그인 라우트의 처리 본문(순수 의존성 주입) — route.ts는 이 결과를 NextResponse로 옮기기만 한다.
 * 그래서 DB·그룹웨어 없이(가짜 db·가짜 업스트림) 라우트 수준 시험이 가능하다(tests/auth-routes.test.ts).
 *
 * 근거(원본): work-library bf38b8d src/app/api/auth/{login,otp}/route.ts. 순서(기준 §1.2·§6.1):
 *   CSRF(checkJsonSameOrigin) → [임직원: 그룹웨어 키 미설정이면 503] → 입력 검사(zod) → [OTP: pending 쿠키 검사] → IP 판정(resolveClientIp, 모르면 IP 한도만 건너뜀 — 결정 B)
 *   → attemptLogin(업스트림 호출 **전** 예약) → 업스트림 호출 → 3분류 → 응답 매핑(거부는 고정 문구) → 쿠키
 * 차이:
 *   - 최고관리자 차단 단계 없음(이 서비스에는 최고관리자 경로가 없다 — 총괄 결정).
 *   - 이메일·비밀번호 로그인(handlePasswordLogin, 이 서비스 고유·주인 결정 유지)에도 같은 순서·같은 한도(scope 'password').
 *   - 응답 본문은 이 저장소 관례 `{ error }`(원본 `{ ok:false, message }`).
 * 그룹웨어에는 사용자가 입력한 사번을 trim만 해서 보낸다(원본과 같음). NFKC·소문자 정규화는 한도 키·pending 비교·계정 연결에만 쓴다.
 */
import { randomBytes } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { hashPassword, verifyPassword as bcryptVerify } from './auth'
import {
  BAD_REQUEST_MESSAGE,
  KTL_REJECTED_MESSAGE,
  KTL_UNAVAILABLE_MESSAGE,
  OTP_REJECTED_MESSAGE,
  PASSWORD_REJECTED_MESSAGE,
  PENDING_INVALID_MESSAGE,
  UPSTREAM_UNREACHABLE_MESSAGE,
} from './auth-messages'
import { peerAddrHookInstalled, resolveClientIp, type ClientIpInfo } from './client-ip'
import { normalizeEmail } from './email'
import { verifyCredentials as ktlVerifyCredentials, verifyOtp as ktlVerifyOtp, type UpstreamResult } from './ktl'
import { PENDING_COOKIE, PENDING_COOKIE_PATH, PENDING_TTL_SECONDS, matchPendingLoginId, signPendingToken } from './ktl-pending'
import { normalizeEmployeeNo, type ResolveKtlUserResult } from './ktl-user'
import { LOGIN_BUSY_MESSAGE, LOGIN_GATES, LOGIN_THROTTLE, LOGIN_THROTTLED_MESSAGE, PASSWORD_ADMIN_RULE, attemptLogin, type LoginGates, type LoginScope } from './login-throttle'
import { checkJsonSameOrigin } from './request-guard'
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, shouldUseSecureCookie, signSessionToken } from './session'

type Env = Record<string, string | undefined>
type HeaderLike = { get(name: string): string | null }

export interface AuthRequest {
  headers: HeaderLike
  cookie(name: string): string | undefined
  json(): Promise<unknown>
}

export interface CookieSpec {
  name: string
  value: string
  path: string
  maxAge: number
  httpOnly: true
  sameSite: 'lax'
  secure: boolean
}

export interface AuthResult {
  status: number
  body: Record<string, unknown>
  cookies: CookieSpec[]
}

export interface PasswordUserRow {
  id: string
  email: string
  isActive: boolean
  passwordHash: string | null
  /** 사번이 연결된 계정이면 값이 있다 → 이메일 로그인 거부(OTP 우회 차단), 시스템 관리자 예외만 허용. */
  employeeNo: string | null
  systemRole: string
}

export interface AuthDeps {
  /** 한도 버킷 저장소(rate_limit_buckets). */
  db: PrismaClient
  verifyCredentials?: (loginId: string, password: string) => Promise<UpstreamResult>
  verifyOtp?: (loginId: string, pincode: string) => Promise<UpstreamResult>
  /** OTP 통과 후 계정 연결(src/lib/ktl-user.ts resolveKtlUser를 prisma로 감싼 것). */
  resolveUser?: (loginId: string) => Promise<ResolveKtlUserResult>
  /** 이메일 로그인용 사용자 조회(정규화 이메일). */
  findPasswordUser?: (email: string) => Promise<PasswordUserRow | null>
  verifyPassword?: (plain: string, hash: string) => Promise<boolean>
  gates?: LoginGates
  env?: Env
  hookInstalled?: boolean
}

const json = (status: number, body: Record<string, unknown>, cookies: CookieSpec[] = []): AuthResult => ({ status, body, cookies })
const err = (status: number, error: string, cookies: CookieSpec[] = []): AuthResult => json(status, { error }, cookies)

function cookie(name: string, value: string, path: string, maxAge: number, env: Env): CookieSpec {
  return { name, value, path, maxAge, httpOnly: true, sameSite: 'lax', secure: shouldUseSecureCookie(env) }
}
const clearPending = (env: Env) => cookie(PENDING_COOKIE, '', PENDING_COOKIE_PATH, 0, env)

async function parseBody<T>(req: AuthRequest, schema: z.ZodType<T>, fallback: string): Promise<{ ok: true; data: T } | { ok: false; res: AuthResult }> {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return { ok: false, res: err(400, fallback) }
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return { ok: false, res: err(400, parsed.error.issues[0]?.message || fallback) }
  return { ok: true, data: parsed.data }
}

/** 그룹웨어 AES 키가 설정됐는가(결정 E). 없으면 임직원 라우트는 503 — 한도 예약(attemptLogin)·그룹웨어 호출 없음. */
export function ktlKeyConfigured(env: Env): boolean {
  return !!env.KTL_AUTH_AES_KEY?.trim()
}

function ipOf(req: AuthRequest, deps: AuthDeps): ClientIpInfo {
  return resolveClientIp(req.headers, deps.env ?? process.env, deps.hookInstalled ?? peerAddrHookInstalled())
}

/**
 * 429(한도 초과·혼잡) 한 줄 로그 — 운영 관측용(docs/tanzu-deploy.md 관측 절차). 판정된 접속자 주소·판정 방식·공인 여부·경로만.
 * 사번·이메일·비밀번호·OTP·토큰은 넣지 않는다.
 */
export function throttleLogLine(kind: 'busy' | 'throttled', scope: LoginScope, info: ClientIpInfo): string {
  return `[auth] 429 ${kind} scope=${scope} source=${info.source} ip=${info.ip ?? '-'} ipLimits=${info.ipLimits ? 'on' : 'off'}`
}

function throttleResult(kind: 'busy' | 'throttled', scope: LoginScope, info: ClientIpInfo, cookies: CookieSpec[] = []): AuthResult {
  console.warn(throttleLogLine(kind, scope, info))
  return err(429, kind === 'busy' ? LOGIN_BUSY_MESSAGE : LOGIN_THROTTLED_MESSAGE, cookies)
}

// ── ① 임직원 1단계: 사번·그룹웨어 비밀번호 ───────────────────────────────────────
const KtlLoginBody = z.object({
  loginId: z.string().min(1, '사원번호를 입력하세요.').max(64),
  password: z.string().min(1, '비밀번호를 입력하세요.').max(128),
})

export async function handleKtlLogin(req: AuthRequest, deps: AuthDeps): Promise<AuthResult> {
  const env = deps.env ?? process.env
  const guard = checkJsonSameOrigin(req.headers, env)
  if (!guard.ok) return err(guard.status, BAD_REQUEST_MESSAGE)
  if (!ktlKeyConfigured(env)) return err(503, KTL_UNAVAILABLE_MESSAGE)

  const body = await parseBody(req, KtlLoginBody, '입력 정보가 올바르지 않습니다.')
  if (!body.ok) return body.res
  // 사번 형식이 아니면('@'·공백·제어문자) 그룹웨어 호출·한도 예약 전에 거부(입력 검사)
  if (!normalizeEmployeeNo(body.data.loginId)) return err(400, '사원번호 형식이 올바르지 않습니다.')

  const info = ipOf(req, deps)

  const verify = deps.verifyCredentials ?? ktlVerifyCredentials
  try {
    // 예약(원자적 증가) 후 그룹웨어 호출 — 막힌 요청·동시에 쏜 초과 요청은 그룹웨어에 닿지 않는다.
    const attempt = await attemptLogin(deps.db, { scope: 'ktl', id: body.data.loginId, ip: info.ip, ipLimits: info.ipLimits }, async () => {
      const r = await verify(body.data.loginId, body.data.password)
      return { outcome: r.ok ? ('ok' as const) : r.kind, value: r }
    }, { gates: deps.gates ?? LOGIN_GATES })
    if (attempt.kind !== 'done') return throttleResult(attempt.kind, 'ktl', info)
    const r = attempt.value
    if (!r.ok) {
      // 거부는 고정 문구(그룹웨어 메시지 노출 금지). 연결 실패는 실패 횟수에 넣지 않는다(연결 실패 상한에만 1).
      return r.kind === 'rejected' ? err(401, KTL_REJECTED_MESSAGE) : err(503, UPSTREAM_UNREACHABLE_MESSAGE)
    }
    const pending = await signPendingToken(body.data.loginId)
    return json(200, { ok: true, step: 2 }, [cookie(PENDING_COOKIE, pending, PENDING_COOKIE_PATH, PENDING_TTL_SECONDS, env)])
  } catch (e) {
    console.error('[auth/ktl/login] error:', (e as Error)?.message)
    return err(500, '인증 서버 처리 중 오류가 발생했습니다.')
  }
}

// ── ① 임직원 2단계: 그룹웨어 Google OTP ─────────────────────────────────────────
const KtlOtpBody = z.object({
  loginId: z.string().min(1).max(64),
  otp: z.string().min(4, 'OTP 코드를 입력하세요.').max(10),
})

export async function handleKtlOtp(req: AuthRequest, deps: AuthDeps): Promise<AuthResult> {
  const env = deps.env ?? process.env
  const guard = checkJsonSameOrigin(req.headers, env)
  if (!guard.ok) return err(guard.status, BAD_REQUEST_MESSAGE)
  if (!ktlKeyConfigured(env)) return err(503, KTL_UNAVAILABLE_MESSAGE)

  const body = await parseBody(req, KtlOtpBody, '입력 정보가 올바르지 않습니다.')
  if (!body.ok) return body.res

  // 비밀번호 단계를 통과한 같은 사번의 pending 쿠키가 없으면 OTP 단계에 닿지 못한다(401).
  const pendingId = await matchPendingLoginId(req.cookie(PENDING_COOKIE), body.data.loginId)
  if (!pendingId) return err(401, PENDING_INVALID_MESSAGE)

  const info = ipOf(req, deps)

  const verify = deps.verifyOtp ?? ktlVerifyOtp
  try {
    const attempt = await attemptLogin(deps.db, { scope: 'otp', id: pendingId, ip: info.ip, ipLimits: info.ipLimits }, async () => {
      const r = await verify(pendingId, body.data.otp)
      return { outcome: r.ok ? ('ok' as const) : r.kind, value: r }
    }, { gates: deps.gates ?? LOGIN_GATES })
    // 혼잡은 이 사용자의 한도와 무관 — pending을 지우면 공격 부하만으로 정상 사용자가 1단계로 밀려난다(유지).
    if (attempt.kind === 'busy') return throttleResult('busy', 'otp', info)
    // 한도 초과는 pending도 지워 처음부터 다시(비밀번호 단계 한도까지 다시 거치게).
    if (attempt.kind === 'throttled') return throttleResult('throttled', 'otp', info, [clearPending(env)])
    const r = attempt.value
    if (!r.ok) return r.kind === 'rejected' ? err(401, OTP_REJECTED_MESSAGE) : err(503, UPSTREAM_UNREACHABLE_MESSAGE)

    if (!deps.resolveUser) throw new Error('resolveUser 미주입')
    const resolved = await deps.resolveUser(pendingId)
    if (resolved.kind !== 'session') return err(403, resolved.message)

    const token = await signSessionToken({ userId: resolved.userId })
    return json(200, { ok: true, redirectUrl: '/' }, [
      cookie(SESSION_COOKIE_NAME, token, '/', SESSION_TTL_SECONDS, env),
      clearPending(env),
    ])
  } catch (e) {
    console.error('[auth/ktl/otp] error:', (e as Error)?.message)
    return err(500, 'OTP 처리 중 오류가 발생했습니다.')
  }
}

// ── 이메일·비밀번호(기존 경로 유지, 주인 결정) ─────────────────────────────────────
const PasswordBody = z.object({
  email: z.string().min(1, '이메일과 비밀번호를 입력해주세요.').max(254),
  password: z.string().min(1, '이메일과 비밀번호를 입력해주세요.').max(128),
})

let dummyHash: Promise<string> | null = null
/** 계정이 없거나 비밀번호가 없는 계정에도 같은 비용의 bcrypt 비교를 한다(응답 시간으로 계정 존재를 구분하기 어렵게). */
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(24).toString('hex'))
  return dummyHash
}

/** 이메일 로그인 식별자: 형식이 맞으면 normalizeEmail, 아니면 trim·소문자(기존에 저장된 비표준 주소 계정이 잠기지 않게). */
export function passwordLoginKey(raw: string): string {
  return normalizeEmail(raw) ?? raw.trim().toLowerCase()
}

/** 시스템 관리자 예외 이메일(ADMIN_EMAIL을 passwordLoginKey로 정규화). 비어 있으면 null(예외 없음). */
export function adminEmailKey(env: Env): string | null {
  const raw = env.ADMIN_EMAIL?.trim()
  return raw ? passwordLoginKey(raw) : null
}

/**
 * 이메일 로그인을 허용하는 계정인가(OTP 우회 차단, 2026-12-28 총괄 결정).
 * 사번이 연결된 계정(employeeNo 있음)은 그룹웨어 OTP를 거쳐야 한다 → 이메일 로그인 거부.
 * 예외 하나: systemRole ADMIN이면서 email이 ADMIN_EMAIL과 같은(정규화 비교) 시스템 관리자 — 사번이 있어도 허용(비상 입구).
 */
export function passwordLoginAllowed(user: PasswordUserRow, adminKey: string | null): boolean {
  if (user.employeeNo === null) return true
  return adminKey !== null && user.systemRole === 'ADMIN' && passwordLoginKey(user.email) === adminKey
}

export async function handlePasswordLogin(req: AuthRequest, deps: AuthDeps): Promise<AuthResult> {
  const env = deps.env ?? process.env
  const guard = checkJsonSameOrigin(req.headers, env)
  if (!guard.ok) return err(guard.status, BAD_REQUEST_MESSAGE)

  const body = await parseBody(req, PasswordBody, '이메일과 비밀번호를 입력해주세요.')
  if (!body.ok) return body.res
  const email = passwordLoginKey(body.data.email)

  const info = ipOf(req, deps)

  if (!deps.findPasswordUser) throw new Error('findPasswordUser 미주입')
  const find = deps.findPasswordUser
  const verify = deps.verifyPassword ?? bcryptVerify
  const gates = deps.gates ?? LOGIN_GATES
  // 관리자 예외 한도(하루 한도 없음, 롤링 30분 3회는 유지)는 **입력 이메일만으로** 정한다 — 그룹웨어·DB 조회 전이라
  // 계정 존재 여부가 한도 동작으로 드러나지 않고 DB 조회도 늘지 않는다. 실제 ADMIN 여부는 아래 인증 단계에서 확인.
  const adminKey = adminEmailKey(env)
  const rule = adminKey !== null && email === adminKey ? PASSWORD_ADMIN_RULE : LOGIN_THROTTLE.password
  try {
    const attempt = await attemptLogin(deps.db, { scope: 'password', id: email, ip: info.ip, ipLimits: info.ipLimits }, async () => {
      // 사용자 조회도 로그인 경로의 DB 작업 — DB 게이트 안에서(버리지 않고 줄 맨 앞, 동시 DB 작업 상한 유지).
      const user = await gates.db.runPriority(() => find(email))
      // 없는 계정·비밀번호 없는 계정(KTL 전용)·비활성 계정·사번 연결 계정(관리자 예외 제외)·틀린 비밀번호를
      // 모두 같은 '거부'로(문구·상태·한도 계수 동일). bcrypt 비교는 항상 한 번 한다(사번 연결 계정도 실제 해시로 비교 — 같은 시간).
      const hash = user?.passwordHash ?? (await getDummyHash())
      const match = await verify(body.data.password, hash)
      const ok = !!user && !!user.passwordHash && user.isActive && match && passwordLoginAllowed(user, adminKey)
      return { outcome: ok ? ('ok' as const) : ('rejected' as const), value: ok ? user!.id : null }
    }, { gates, rule })
    if (attempt.kind !== 'done') return throttleResult(attempt.kind, 'password', info)
    if (attempt.outcome !== 'ok' || !attempt.value) return err(401, PASSWORD_REJECTED_MESSAGE)

    const token = await signSessionToken({ userId: attempt.value })
    return json(200, { ok: true }, [cookie(SESSION_COOKIE_NAME, token, '/', SESSION_TTL_SECONDS, env)])
  } catch (e) {
    console.error('[auth/login] error:', (e as Error)?.message)
    return err(500, '로그인 처리 중 오류가 발생했습니다.')
  }
}
