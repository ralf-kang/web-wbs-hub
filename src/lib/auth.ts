import { SignJWT, jwtVerify } from 'jose'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'

export const SESSION_COOKIE_NAME = 'wbs_session'
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14 // 14일

export interface SessionPayload {
  userId: string
}

function getAuthSecret(): Uint8Array {
  const secret = process.env.AUTH_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('AUTH_SECRET 환경변수가 설정되지 않았습니다.')
    }
    return new TextEncoder().encode('dev-only-insecure-auth-secret')
  }
  return new TextEncoder().encode(secret)
}

export async function signSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ userId: payload.userId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(getAuthSecret())
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getAuthSecret())
    if (typeof payload.userId !== 'string' || !payload.userId) return null
    return { userId: payload.userId }
  } catch {
    return null
  }
}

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

export function shouldUseSecureCookie(): boolean {
  return process.env.COOKIE_SECURE === '1'
}
