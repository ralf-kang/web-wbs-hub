import 'server-only'
import { cookies } from 'next/headers'
import type { ProjectRole, SystemRole, User } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/auth'
import { hasMinRole } from '@/lib/permissions'

export class AuthError extends Error {
  status: number
  constructor(message: string, status = 401) {
    super(message)
    this.status = status
  }
}

export type SafeUser = Pick<
  User,
  'id' | 'email' | 'name' | 'department' | 'systemRole' | 'isActive' | 'mustChangePassword' | 'createdAt'
>

export async function getCurrentUser(): Promise<SafeUser | null> {
  const cookieStore = await cookies()
  const rawToken = cookieStore.get(SESSION_COOKIE_NAME)?.value
  if (!rawToken) return null

  const session = await verifySessionToken(rawToken)
  if (!session) return null

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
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

  if (!user || !user.isActive) return null
  return user
}

export async function requireUser(): Promise<SafeUser> {
  const user = await getCurrentUser()
  if (!user) throw new AuthError('로그인이 필요합니다.', 401)
  return user
}

export async function requireAdmin(): Promise<SafeUser> {
  const user = await requireUser()
  if (user.systemRole !== ('ADMIN' satisfies SystemRole)) {
    throw new AuthError('관리자 권한이 필요합니다.', 403)
  }
  return user
}

export interface ProjectAuthContext {
  user: SafeUser
  role: ProjectRole
}

export async function requireProjectRole(
  projectId: string,
  minRole: ProjectRole = 'VIEWER'
): Promise<ProjectAuthContext> {
  const user = await requireUser()

  const membership = await prisma.projectMember.findUnique({
    where: {
      projectId_userId: { projectId, userId: user.id },
    },
    select: { role: true },
  })

  // 시스템 ADMIN은 모든 프로젝트에 OWNER 수준 접근 허용 (관리·복구 목적)
  const effectiveRole: ProjectRole | null =
    membership?.role ?? (user.systemRole === 'ADMIN' ? 'OWNER' : null)

  if (!effectiveRole || !hasMinRole(effectiveRole, minRole)) {
    throw new AuthError('이 프로젝트에 대한 권한이 없습니다.', 403)
  }

  return { user, role: effectiveRole }
}
