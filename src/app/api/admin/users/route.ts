import { NextResponse } from 'next/server'
import crypto from 'node:crypto'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { hashPassword } from '@/lib/auth'
import { requireAdmin } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'

export async function GET() {
  try {
    await requireAdmin()
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        email: true,
        name: true,
        department: true,
        systemRole: true,
        isActive: true,
        mustChangePassword: true,
        createdAt: true,
        _count: { select: { memberships: true } },
      },
    })
    return NextResponse.json({ users })
  } catch (err) {
    return handleApiError(err)
  }
}

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(60),
  department: z.string().max(80).optional(),
  systemRole: z.enum(['ADMIN', 'USER']).default('USER'),
  tempPassword: z.string().min(6).max(64).optional(),
})

export async function POST(request: Request) {
  try {
    await requireAdmin()
    const body = await request.json()
    const parsed = createUserSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '이메일, 이름 등 입력값을 확인해주세요.' }, { status: 400 })
    }

    const email = parsed.data.email.trim().toLowerCase()
    const existing = await prisma.user.findUnique({ where: { email } })
    if (existing) {
      return NextResponse.json({ error: '이미 등록된 이메일입니다.' }, { status: 409 })
    }

    const issuedPassword =
      parsed.data.tempPassword?.trim() || crypto.randomBytes(6).toString('base64url')
    const passwordHash = await hashPassword(issuedPassword)

    const user = await prisma.user.create({
      data: {
        email,
        name: parsed.data.name.trim(),
        department: parsed.data.department?.trim() || null,
        systemRole: parsed.data.systemRole,
        passwordHash,
        mustChangePassword: true,
      },
      select: {
        id: true,
        email: true,
        name: true,
        department: true,
        systemRole: true,
        isActive: true,
        mustChangePassword: true,
        createdAt: true,
      },
    })

    return NextResponse.json({ user, issuedPassword }, { status: 201 })
  } catch (err) {
    return handleApiError(err)
  }
}
