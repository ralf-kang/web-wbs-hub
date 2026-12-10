import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { generateInviteToken, sha256Hex } from '@/lib/auth'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'

const postSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('ADD_MEMBER'),
    email: z.string().email(),
    role: z.enum(['OWNER', 'EDITOR', 'COMMENTER', 'VIEWER']).default('EDITOR'),
  }),
  z.object({
    action: z.literal('UPDATE_ROLE'),
    userId: z.string().min(1),
    role: z.enum(['OWNER', 'EDITOR', 'COMMENTER', 'VIEWER']),
  }),
  z.object({
    action: z.literal('CREATE_INVITE'),
    role: z.enum(['OWNER', 'EDITOR', 'COMMENTER', 'VIEWER']).default('EDITOR'),
    label: z.string().max(80).optional(),
    expiresDays: z.number().int().min(1).max(365).optional(),
    maxUses: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    action: z.literal('REVOKE_INVITE'),
    inviteId: z.string().min(1),
  }),
])

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params
    const { user } = await requireProjectRole(id, 'OWNER')
    const body = await request.json()
    const parsed = postSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '요청 형식을 확인해주세요.' }, { status: 400 })
    }

    if (parsed.data.action === 'ADD_MEMBER') {
      const target = await prisma.user.findUnique({
        where: { email: parsed.data.email.trim().toLowerCase() },
      })
      if (!target) {
        return NextResponse.json(
          { error: '해당 이메일의 계정이 없습니다. 초대 링크를 발급하거나 관리자에게 계정 발급을 요청하세요.' },
          { status: 404 }
        )
      }
      const member = await prisma.projectMember.upsert({
        where: { projectId_userId: { projectId: id, userId: target.id } },
        update: { role: parsed.data.role },
        create: { projectId: id, userId: target.id, role: parsed.data.role },
        include: {
          user: { select: { id: true, name: true, email: true, department: true } },
        },
      })
      return NextResponse.json({ member }, { status: 201 })
    }

    if (parsed.data.action === 'UPDATE_ROLE') {
      const member = await prisma.projectMember.update({
        where: { projectId_userId: { projectId: id, userId: parsed.data.userId } },
        data: { role: parsed.data.role },
      })
      return NextResponse.json({ member })
    }

    if (parsed.data.action === 'CREATE_INVITE') {
      const rawToken = generateInviteToken()
      const tokenHash = sha256Hex(rawToken)
      const expiresAt = parsed.data.expiresDays
        ? new Date(Date.now() + parsed.data.expiresDays * 86400 * 1000)
        : null

      const invite = await prisma.inviteLink.create({
        data: {
          projectId: id,
          tokenHash,
          role: parsed.data.role,
          label: parsed.data.label?.trim() || null,
          expiresAt,
          maxUses: parsed.data.maxUses ?? null,
          createdById: user.id,
        },
      })

      return NextResponse.json({ invite, rawToken }, { status: 201 })
    }

    if (parsed.data.action === 'REVOKE_INVITE') {
      await prisma.inviteLink.updateMany({
        where: { id: parsed.data.inviteId, projectId: id },
        data: { isRevoked: true },
      })
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: '지원하지 않는 작업입니다.' }, { status: 400 })
  } catch (err) {
    return handleApiError(err)
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params
    const { user } = await requireProjectRole(id, 'OWNER')
    const { searchParams } = new URL(request.url)
    const userId = searchParams.get('userId')
    if (!userId) {
      return NextResponse.json({ error: 'userId가 필요합니다.' }, { status: 400 })
    }
    if (userId === user.id) {
      return NextResponse.json({ error: '본인을 프로젝트에서 제거할 수 없습니다.' }, { status: 400 })
    }
    await prisma.projectMember.deleteMany({
      where: { projectId: id, userId },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleApiError(err)
  }
}
