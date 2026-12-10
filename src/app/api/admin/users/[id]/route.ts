import { NextResponse } from 'next/server'
import crypto from 'node:crypto'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { hashPassword } from '@/lib/auth'
import { requireAdmin } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'

const patchUserSchema = z.object({
  isActive: z.boolean().optional(),
  systemRole: z.enum(['ADMIN', 'USER']).optional(),
  resetPassword: z.boolean().optional(),
  tempPassword: z.string().min(6).max(64).optional(),
})

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await requireAdmin()
    const { id } = await context.params
    const body = await request.json()
    const parsed = patchUserSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '잘못된 요청입니다.' }, { status: 400 })
    }

    if (id === admin.id && parsed.data.isActive === false) {
      return NextResponse.json({ error: '본인 계정은 비활성화할 수 없습니다.' }, { status: 400 })
    }

    let issuedPassword: string | undefined
    const data: {
      isActive?: boolean
      systemRole?: 'ADMIN' | 'USER'
      passwordHash?: string
      mustChangePassword?: boolean
    } = {}

    if (parsed.data.isActive !== undefined) data.isActive = parsed.data.isActive
    if (parsed.data.systemRole !== undefined) data.systemRole = parsed.data.systemRole

    if (parsed.data.resetPassword) {
      issuedPassword =
        parsed.data.tempPassword?.trim() || crypto.randomBytes(6).toString('base64url')
      data.passwordHash = await hashPassword(issuedPassword)
      data.mustChangePassword = true
    }

    const user = await prisma.user.update({
      where: { id },
      data,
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

    return NextResponse.json({ user, issuedPassword })
  } catch (err) {
    return handleApiError(err)
  }
}
