/**
 * KTL 그룹웨어 임직원 로그인 2단계: pending 쿠키 확인 → Google OTP → 계정 연결 → wbs_session(7일).
 * 처리 본문: src/lib/auth-handlers.ts handleKtlOtp (근거: work-library bf38b8d src/app/api/auth/otp/route.ts).
 */
export const runtime = 'nodejs'

import type { NextRequest } from 'next/server'
import { handleKtlOtp } from '@/lib/auth-handlers'
import { authDeps, toAuthRequest, toNextResponse } from '@/server/auth-route'

export async function POST(req: NextRequest) {
  return toNextResponse(await handleKtlOtp(toAuthRequest(req), authDeps))
}
