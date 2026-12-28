import 'server-only'
import { NextResponse, type NextRequest } from 'next/server'
import type { AuthDeps, AuthRequest, AuthResult } from '@/lib/auth-handlers'
import { resolveKtlUser, type KtlUserDb } from '@/lib/ktl-user'
import { prisma } from '@/lib/prisma'

/** NextRequest → 처리 본문 입력(src/lib/auth-handlers.ts). */
export function toAuthRequest(req: NextRequest): AuthRequest {
  return {
    headers: req.headers,
    cookie: (name) => req.cookies.get(name)?.value,
    json: () => req.json(),
  }
}

/** 처리 결과 → NextResponse(쿠키 속성은 결과에 들어 있는 그대로). */
export function toNextResponse(r: AuthResult): NextResponse {
  const res = NextResponse.json(r.body, { status: r.status })
  for (const c of r.cookies) {
    res.cookies.set(c.name, c.value, { httpOnly: c.httpOnly, sameSite: c.sameSite, secure: c.secure, path: c.path, maxAge: c.maxAge })
  }
  return res
}

const USER_SELECT = { id: true, isActive: true, employeeNo: true, email: true, systemRole: true } as const

// resolveKtlUser가 요구하는 최소 인터페이스로 prisma를 감싼다(시험에서는 가짜 db 주입).
const ktlUserDb: KtlUserDb = {
  user: {
    findUnique: (args) => prisma.user.findUnique({ where: args.where, select: USER_SELECT }),
    update: (args) => prisma.user.update({ where: args.where, data: args.data, select: USER_SELECT }),
    create: (args) => prisma.user.create({ data: args.data, select: USER_SELECT }),
  },
}

/** 운영 의존성(실제 DB·실제 그룹웨어). 그룹웨어 호출 함수는 기본값(src/lib/ktl.ts)을 쓴다. */
export const authDeps: AuthDeps = {
  db: prisma,
  // 관리자 계정 보호: ADMIN·ADMIN_EMAIL 계정에는 KTL로 연결·로그인하지 않는다(OTP 통과 뒤 판정, 비활성과 같은 403).
  resolveUser: (loginId) => resolveKtlUser(ktlUserDb, loginId, { adminEmail: process.env.ADMIN_EMAIL }),
  findPasswordUser: (email) =>
    prisma.user.findUnique({ where: { email }, select: { id: true, email: true, isActive: true, passwordHash: true, employeeNo: true, systemRole: true } }),
}
