import { NextResponse } from 'next/server'
import { SESSION_COOKIE_NAME, shouldUseSecureCookie } from '@/lib/session'
import { PENDING_COOKIE, PENDING_COOKIE_PATH } from '@/lib/ktl-pending'

/** 로그아웃: wbs_session·wbs_pending 둘 다 삭제. 무상태 JWT라 서버 쪽 폐기는 없다(즉시 차단은 계정 비활성화 — 가드가 매 요청 DB 재조회). */
export async function POST() {
  const res = NextResponse.json({ ok: true })
  const base = { httpOnly: true, sameSite: 'lax' as const, secure: shouldUseSecureCookie(), maxAge: 0 }
  res.cookies.set(SESSION_COOKIE_NAME, '', { ...base, path: '/' })
  res.cookies.set(PENDING_COOKIE, '', { ...base, path: PENDING_COOKIE_PATH })
  return res
}
