/**
 * KTL 2단계 로그인의 1단계 통과 표식(pending 토큰, 쿠키 `wbs_pending`).
 * 근거(원본): work-library bf38b8d src/lib/auth/pending.ts — 5분, `{typ:'pending', sub}`, Path=/api/auth.
 * 서명 키는 세션과 같은 AUTH_SECRET(32바이트 이상, 코드 기본 키 없음 — session.ts getAuthSecret).
 * 세션 토큰(userId 클레임)과 pending 토큰(typ·sub)은 클레임이 겹치지 않아 서로 대체되지 않는다.
 * jose만 사용(Node 전용 모듈 없음).
 */
import { SignJWT, jwtVerify, type JWTPayload } from 'jose'
import { getAuthSecret } from './session'

export const PENDING_COOKIE = 'wbs_pending'
export const PENDING_COOKIE_PATH = '/api/auth'
export const PENDING_TTL_SECONDS = 300 // 5분

export interface PendingPayload extends JWTPayload {
  typ: 'pending'
  sub: string
}

export async function signPendingToken(loginId: string): Promise<string> {
  return new SignJWT({ typ: 'pending', sub: loginId.trim() })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${PENDING_TTL_SECONDS}s`)
    .sign(getAuthSecret())
}

/** 유효한 pending 토큰이면 sub(1단계 사번), 아니면 null. 서명 키 설정 오류는 null(라우트는 401 — 기동 검사가 먼저 막는다). */
export async function verifyPendingToken(token: string | undefined | null): Promise<string | null> {
  if (!token) return null
  try {
    const { payload } = await jwtVerify<PendingPayload>(token, getAuthSecret(), { algorithms: ['HS256'] })
    if (payload.typ === 'pending' && typeof payload.sub === 'string' && payload.sub) {
      return payload.sub
    }
    return null
  } catch {
    return null
  }
}

/** 사번 비교용 정규화(NFKC → trim → 소문자). */
function idKey(v: string): string {
  return v.normalize('NFKC').trim().toLowerCase()
}

/**
 * OTP 단계: pending 쿠키가 유효하고 그 sub가 요청 body.loginId와 (NFKC·trim·대소문자 무시) 같을 때만 sub를 돌려준다.
 * 다르거나 만료·위조면 null(라우트는 401). 비밀번호 단계를 통과하지 않으면 OTP 단계에 닿지 못한다.
 */
export async function matchPendingLoginId(token: string | undefined | null, loginId: string): Promise<string | null> {
  const pending = await verifyPendingToken(token)
  if (!pending) return null
  return idKey(pending) === idKey(loginId) ? pending : null
}
