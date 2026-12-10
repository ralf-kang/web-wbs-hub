import { redirect } from 'next/navigation'
import { getCurrentUser } from '@/server/auth-guard'
import { ProjectHubClient } from '@/components/ProjectHubClient'

export const dynamic = 'force-dynamic'

export default async function HomePage() {
  const user = await getCurrentUser()
  if (!user) {
    redirect('/login')
  }

  return (
    <ProjectHubClient
      initialUser={{
        id: user.id,
        email: user.email,
        name: user.name,
        department: user.department,
        systemRole: user.systemRole,
        mustChangePassword: user.mustChangePassword,
      }}
    />
  )
}
