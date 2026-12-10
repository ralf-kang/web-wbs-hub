import type { ProjectRole } from '@prisma/client'

const ROLE_RANK: Record<ProjectRole, number> = {
  VIEWER: 1,
  COMMENTER: 2,
  EDITOR: 3,
  OWNER: 4,
}

export function hasMinRole(role: ProjectRole | null | undefined, minRole: ProjectRole): boolean {
  if (!role) return false
  return ROLE_RANK[role] >= ROLE_RANK[minRole]
}

export function canEditWbs(role: ProjectRole | null | undefined): boolean {
  return hasMinRole(role, 'EDITOR')
}

export function canComment(role: ProjectRole | null | undefined): boolean {
  return hasMinRole(role, 'COMMENTER')
}

export function canManageProject(role: ProjectRole | null | undefined): boolean {
  return hasMinRole(role, 'OWNER')
}

export const ROLE_LABELS: Record<ProjectRole, string> = {
  OWNER: 'PM / 소유자',
  EDITOR: '편집자 (팀원)',
  COMMENTER: '검토/코멘트 (발주·감리)',
  VIEWER: '조회 전용',
}
