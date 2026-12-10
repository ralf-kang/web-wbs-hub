import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { hashPassword, verifyPassword } from '@/lib/auth'
import { requireUser } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'

export async function GET() {
  try {
    const user = await requireUser()
    return NextResponse.json({ user })
  } catch (err) {
    return handleApiError(err)
  }
}

const patchMeSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  department: z.string().max(80).optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().min(6).max(100).optional(),
})

export async function PATCH(request: Request) {
  try {
    const user = await requireUser()
    const body = await request.json()
    const parsed = patchMeSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '입력값을 확인해주세요.' }, { status: 400 })
    }

    const updateData: {
      name?: string
      department?: string | null
      passwordHash?: string
      mustChangePassword?: boolean
    } = {}

    if (parsed.data.name) updateData.name = parsed.data.name.trim()
    if (parsed.data.department !== undefined) {
      updateData.department = parsed.data.department.trim() || null
    }

    if (parsed.data.newPassword) {
      const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
      if (!dbUser) return NextResponse.json({ error: '사용자를 찾을 수 없습니다.' }, { status: 404 })
      if (!dbUser.mustChangePassword) {
        if (!parsed.data.currentPassword) {
          return NextResponse.json({ error: '현재 비밀번호를 입력해주세요.' }, { status: 400 })
        }
        const ok = await verifyPassword(parsed.data.currentPassword, dbUser.passwordHash)
        if (!ok) {
          return NextResponse.json({ error: '현재 비밀번호가 일치하지 않습니다.' }, { status: 400 })
        }
      }
      updateData.passwordHash = await hashPassword(parsed.data.newPassword)
      updateData.mustChangePassword = false
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: updateData,
      select: {
        id: true,
        email: true,
        name: true,
        department: true,
        systemRole: true,
        mustChangePassword: true,
      },
    })

    return NextResponse.json({ user: updated })
  } catch (err) {
    return handleApiError(err)
  }
}
