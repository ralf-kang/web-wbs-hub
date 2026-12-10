import { redirect } from 'next/navigation'
import { getCurrentUser } from '@/server/auth-guard'
import { ProjectWorkspaceClient } from '@/components/workspace/ProjectWorkspaceClient'

export const dynamic = 'force-dynamic'

export default async function ProjectPage(context: {
  params: Promise<{ id: string }>
}) {
  const user = await getCurrentUser()
  if (!user) {
    redirect('/login')
  }

  const { id } = await context.params

  return (
    <ProjectWorkspaceClient
      projectId={id}
      currentUser={{
        id: user.id,
        name: user.name,
        email: user.email,
      }}
    />
  )
}
