import { redirect } from 'next/navigation'
import { prisma } from '@/lib/prisma'
import { getCurrentUser } from '@/server/auth-guard'
import { ProjectHubClient } from '@/components/ProjectHubClient'

export const dynamic = 'force-dynamic'

export default async function HomePage() {
  const user = await getCurrentUser()
  if (!user) {
    redirect('/login')
  }

  // 비밀번호 보유 여부만 별도 조회(SafeUser/GET /api/auth/me에 해시를 싣지 않기 위함).
  // KTL 임직원 로그인 전용 계정(passwordHash null)은 비밀번호 변경 버튼을 숨긴다.
  const pw = await prisma.user.findUnique({ where: { id: user.id }, select: { passwordHash: true } })
  const hasPassword = !!pw?.passwordHash

  return (
    <ProjectHubClient
      initialUser={{
        id: user.id,
        email: user.email,
        name: user.name,
        department: user.department,
        systemRole: user.systemRole,
        mustChangePassword: user.mustChangePassword,
        hasPassword,
      }}
    />
  )
}
