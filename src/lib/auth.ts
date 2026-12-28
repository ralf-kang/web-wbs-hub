import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'

// 세션 토큰·쿠키 설정은 Edge 안전 모듈(session.ts)에 있다. 기존 import 경로 호환을 위해 다시 내보낸다.
export {
  AUTH_SECRET_MIN_BYTES,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  getAuthSecret,
  shouldUseSecureCookie,
  signSessionToken,
  verifySessionToken,
} from './session'
export type { SessionPayload } from './session'

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10)
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash)
}

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex')
}

export function generateInviteToken(): string {
  return crypto.randomBytes(24).toString('base64url')
}
