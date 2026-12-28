/**
 * 이메일·비밀번호 로그인(기존 경로 유지 — 주인 결정). 사번 경로와 같은 CSRF·IP 판정·실패 한도(scope 'password')·고정 문구.
 * 처리 본문: src/lib/auth-handlers.ts handlePasswordLogin.
 */
export const runtime = 'nodejs'

import type { NextRequest } from 'next/server'
import { handlePasswordLogin } from '@/lib/auth-handlers'
import { authDeps, toAuthRequest, toNextResponse } from '@/server/auth-route'

export async function POST(req: NextRequest) {
  return toNextResponse(await handlePasswordLogin(toAuthRequest(req), authDeps))
}
