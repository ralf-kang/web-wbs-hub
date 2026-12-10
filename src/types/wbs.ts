export type ProjectRole = 'OWNER' | 'EDITOR' | 'COMMENTER' | 'VIEWER'
export type ProjectCategory = 'SI' | 'INFRA' | 'ETC'
export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'DONE' | 'DELAYED' | 'HOLD'

export interface HolidayItem {
  date: string
  name: string
}

export interface ProjectSummaryDto {
  id: string
  name: string
  code: string | null
  category: ProjectCategory
  description: string | null
  status: 'ACTIVE' | 'ARCHIVED'
  startDate: string | null
  endDate: string | null
  baselineLockedAt: string | null
  updatedAt: string
  myRole: ProjectRole
  memberCount: number
  taskCount: number
  totalRowCount: number
  delayedCount: number
  unresolvedComments: number
  referenceCount: number
  progress: number
  plannedProgress: number
}

export interface ProjectMemberDto {
  id: string
  projectId: string
  userId: string
  role: ProjectRole
  user: {
    id: string
    name: string
    email: string
    department: string | null
  }
}

export interface InviteDto {
  id: string
  label: string | null
  role: ProjectRole
  maxUses: number | null
  usedCount: number
  expiresAt: string | null
  createdAt: string
}

export interface ProjectDetailDto {
  id: string
  name: string
  code: string | null
  category: ProjectCategory
  description: string | null
  startDate: string | null
  endDate: string | null
  baselineLockedAt: string | null
  holidaysJson: string
  status: 'ACTIVE' | 'ARCHIVED'
  members: ProjectMemberDto[]
  invites: InviteDto[]
}

export interface WbsTaskDto {
  id: string
  projectId: string
  parentId: string | null
  sortOrder: number
  wbsCode: string
  wbsLevel: number
  isSummary: boolean
  title: string
  note: string | null
  assigneeName: string | null
  deliverable: string | null
  calendarName: string | null
  status: TaskStatus
  baselineStart: string | null
  baselineEnd: string | null
  startDate: string | null
  endDate: string | null
  actualStart: string | null
  actualEnd: string | null
  totalWorkload: number
  totalDays: number
  weight: number
  plannedProgress: number
  progress: number
  version: number
  commentCount: number
  unresolvedCommentCount: number
  referenceCount: number
}

export interface CommentDto {
  id: string
  taskId: string
  projectId: string
  parentCommentId: string | null
  authorId: string
  body: string
  mentionsJson: string
  isResolved: boolean
  resolvedAt: string | null
  createdAt: string
  author: {
    id: string
    name: string
    department: string | null
  }
  resolvedBy: {
    id: string
    name: string
  } | null
}

export interface ReferenceDto {
  id: string
  taskId: string
  projectId: string
  type: 'LINK' | 'FILE'
  tag: string
  title: string
  url: string | null
  filePath: string | null
  fileName: string | null
  fileSize: number | null
  mimeType: string | null
  createdAt: string
  createdBy: {
    id: string
    name: string
  }
  task: {
    id: string
    wbsCode: string
    title: string
  }
}

export interface AuditLogDto {
  id: string
  taskId: string | null
  taskWbsCode: string | null
  taskTitle: string
  projectId: string
  action: string
  fieldName: string | null
  oldValue: string | null
  newValue: string | null
  reason: string | null
  createdAt: string
  actor: {
    id: string
    name: string
  }
}

export interface ProjectWorkspacePayload {
  myRole: ProjectRole
  project: ProjectDetailDto
  tasks: WbsTaskDto[]
  comments: CommentDto[]
  references: ReferenceDto[]
  auditLogs: AuditLogDto[]
}
