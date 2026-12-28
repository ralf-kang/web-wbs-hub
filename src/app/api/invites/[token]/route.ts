import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  hashPassword,
  sha256Hex,
  shouldUseSecureCookie,
  signSessionToken,
} from '@/lib/auth'
import { getCurrentUser } from '@/server/auth-guard'
import { isKtlReservedEmail } from '@/lib/ktl-user'

async function findValidInvite(rawToken: string) {
  const tokenHash = sha256Hex(rawToken)
  const invite = await prisma.inviteLink.findUnique({
    where: { tokenHash },
    include: {
      project: { select: { id: true, name: true, code: true, category: true } },
    },
  })
  if (!invite) return { error: '유효하지 않은 초대 링크입니다.', status: 404 as const }
  if (invite.isRevoked) return { error: '폐기된 초대 링크입니다.', status: 410 as const }
  if (invite.expiresAt && invite.expiresAt < new Date()) {
    return { error: '만료된 초대 링크입니다.', status: 410 as const }
  }
  if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) {
    return { error: '사용 횟수 제한을 초과한 초대 링크입니다.', status: 410 as const }
  }
  return { invite }
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ token: string }> }
) {
  const { token } = await context.params
  const res = await findValidInvite(token)
  if ('error' in res) {
    return NextResponse.json({ error: res.error }, { status: res.status })
  }

  const currentUser = await getCurrentUser()
  return NextResponse.json({
    invite: {
      label: res.invite.label,
      role: res.invite.role,
      project: res.invite.project,
      expiresAt: res.invite.expiresAt,
      maxUses: res.invite.maxUses,
      usedCount: res.invite.usedCount,
    },
    currentUser: currentUser
      ? { id: currentUser.id, email: currentUser.email, name: currentUser.name }
      : null,
  })
}

const acceptSchema = z.object({
  // 비로그인 신규 가입 시 필요
  email: z.string().email().optional(),
  name: z.string().min(1).max(60).optional(),
  department: z.string().max(80).optional(),
  password: z.string().min(6).max(100).optional(),
})

export async function POST(
  request: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await context.params
    const found = await findValidInvite(token)
    if ('error' in found) {
      return NextResponse.json({ error: found.error }, { status: found.status })
    }
    const invite = found.invite
    const currentUser = await getCurrentUser()
    const body = await request.json().catch(() => ({}))
    const parsed = acceptSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '입력 형식이 올바르지 않습니다.' }, { status: 400 })
    }

    let targetUserId = currentUser?.id
    let issueCookie = false

    if (!targetUserId) {
      if (!parsed.data.email || !parsed.data.name || !parsed.data.password) {
        return NextResponse.json(
          { error: '신규 참여자는 이름, 이메일, 비밀번호(6자 이상)를 입력해야 합니다.' },
          { status: 400 }
        )
      }
      const email = parsed.data.email.trim().toLowerCase()
      // 임직원 주소(@ktl.re.kr)는 KTL 임직원 로그인으로만 만들어지게 한다(사번 계정 선점 방지).
      if (isKtlReservedEmail(email)) {
        return NextResponse.json(
          { error: '임직원(@ktl.re.kr) 주소는 직접 가입할 수 없습니다. 임직원(사번)으로 먼저 로그인한 후 초대 링크를 다시 열어주세요.' },
          { status: 400 }
        )
      }
      const existing = await prisma.user.findUnique({ where: { email } })
      if (existing) {
        return NextResponse.json(
          { error: '이미 가입된 이메일입니다. 먼저 로그인한 후 초대 링크를 열어주세요.' },
          { status: 409 }
        )
      }
      const passwordHash = await hashPassword(parsed.data.password)
      const created = await prisma.user.create({
        data: {
          email,
          name: parsed.data.name.trim(),
          department: parsed.data.department?.trim() || null,
          passwordHash,
          systemRole: 'USER',
        },
      })
      targetUserId = created.id
      issueCookie = true
    }

    // 조건부 updateMany로 사용 횟수를 원자적으로 증가
    const updated = await prisma.inviteLink.updateMany({
      where: {
        id: invite.id,
        isRevoked: false,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        ...(invite.maxUses !== null ? { usedCount: { lt: invite.maxUses } } : {}),
      },
      data: { usedCount: { increment: 1 } },
    })

    if (updated.count === 0) {
      return NextResponse.json({ error: '초대 링크가 만료되었거나 모두 사용되었습니다.' }, { status: 410 })
    }

    if (invite.projectId) {
      const existingMember = await prisma.projectMember.findUnique({
        where: {
          projectId_userId: { projectId: invite.projectId, userId: targetUserId },
        },
      })
      if (!existingMember) {
        await prisma.projectMember.create({
          data: {
            projectId: invite.projectId,
            userId: targetUserId,
            role: invite.role,
          },
        })
      }
    }

    const res = NextResponse.json({
      ok: true,
      projectId: invite.projectId,
    })

    if (issueCookie) {
      const jwt = await signSessionToken({ userId: targetUserId })
      res.cookies.set(SESSION_COOKIE_NAME, jwt, {
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureCookie(),
        path: '/',
        maxAge: SESSION_TTL_SECONDS,
      })
    }

    return res
  } catch (err) {
    console.error('[invite accept]', err)
    return NextResponse.json({ error: '초대 수락 중 오류가 발생했습니다.' }, { status: 500 })
  }
}
