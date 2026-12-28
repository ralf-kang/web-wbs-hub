/**
 * 세션 토큰 서명/검증 — jose만 사용(Edge 런타임 안전). src/proxy.ts가 import하므로
 * prisma·bcrypt·node:* 등 Node 전용 모듈을 import하지 말 것.
 * 근거(원본): work-library bf38b8d src/lib/session.ts — 7일, 32바이트 미만 키 거부, 코드 기본 키 없음.
 * 차이: 쿠키 이름 `wbs_session`, 클레임 키는 이 저장소 기존 값 `userId`(원본 `uid`) — 사용자 ID 하나만 담는 점은 같다.
 * 역할·활성 여부는 토큰에 넣지 않는다. 가드(src/server/auth-guard.ts getCurrentUser)가 매 요청 DB에서 다시 읽는다.
 */
import { SignJWT, jwtVerify } from 'jose'

export const SESSION_COOKIE_NAME = 'wbs_session'
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7 // 7일(쿠키 maxAge = JWT exp)
export const AUTH_SECRET_MIN_BYTES = 32

export interface SessionPayload {
  userId: string
}

/**
 * 세션·pending 토큰 공용 서명 키. 미설정이거나 32바이트 미만이면 예외(개발 환경 포함, 코드 기본 키 없음).
 * 기본 키가 있으면 AUTH_SECRET이 빠진 배포에서 누구나 세션을 위조할 수 있다.
 */
export function getAuthSecret(env: Record<string, string | undefined> = process.env): Uint8Array {
  const secret = env.AUTH_SECRET
  if (!secret) throw new Error('AUTH_SECRET is not set')
  const key = new TextEncoder().encode(secret)
  if (key.length < AUTH_SECRET_MIN_BYTES) throw new Error(`AUTH_SECRET is too short (min ${AUTH_SECRET_MIN_BYTES} bytes)`)
  return key
}

export async function signSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ userId: payload.userId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(getAuthSecret())
}

/** 유효하면 { userId }, 위조·만료·형식 오류면 null. 서명 키 설정 오류는 삼키지 않고 던진다. */
export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  const key = getAuthSecret()
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] })
    if (typeof payload.userId !== 'string' || !payload.userId) return null
    return { userId: payload.userId }
  } catch {
    return null
  }
}

export function shouldUseSecureCookie(env: Record<string, string | undefined> = process.env): boolean {
  return env.COOKIE_SECURE === '1'
}
