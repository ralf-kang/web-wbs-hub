import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { recomputeAndPersistProject } from '@/server/wbs-service'
import { emitProjectEvent } from '@/lib/sse-bus'

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params
    const { role } = await requireProjectRole(id, 'VIEWER')

    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        members: {
          orderBy: { createdAt: 'asc' },
          include: {
            user: {
              select: { id: true, name: true, email: true, department: true },
            },
          },
        },
        invites: {
          where: { isRevoked: false },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            label: true,
            role: true,
            maxUses: true,
            usedCount: true,
            expiresAt: true,
            createdAt: true,
          },
        },
      },
    })

    if (!project) {
      return NextResponse.json({ error: '프로젝트를 찾을 수 없습니다.' }, { status: 404 })
    }

    const [tasks, comments, references, auditLogs] = await Promise.all([
      prisma.wbsTask.findMany({
        where: { projectId: id },
        orderBy: { sortOrder: 'asc' },
        include: {
          _count: {
            select: {
              comments: true,
              references: true,
            },
          },
        },
      }),
      prisma.taskComment.findMany({
        where: { projectId: id },
        orderBy: { createdAt: 'asc' },
        include: {
          author: { select: { id: true, name: true, department: true } },
          resolvedBy: { select: { id: true, name: true } },
        },
      }),
      prisma.taskReference.findMany({
        where: { projectId: id },
        orderBy: { createdAt: 'desc' },
        include: {
          createdBy: { select: { id: true, name: true } },
          task: { select: { id: true, wbsCode: true, title: true } },
        },
      }),
      prisma.taskAuditLog.findMany({
        where: { projectId: id },
        orderBy: { createdAt: 'desc' },
        take: 150,
        include: {
          actor: { select: { id: true, name: true } },
        },
      }),
    ])

    // 작업별 미해결 코멘트 수 계산
    const unresolvedByTask: Record<string, number> = {}
    for (const c of comments) {
      if (!c.isResolved) {
        unresolvedByTask[c.taskId] = (unresolvedByTask[c.taskId] ?? 0) + 1
      }
    }

    return NextResponse.json({
      myRole: role,
      project,
      tasks: tasks.map((t) => ({
        ...t,
        commentCount: t._count.comments,
        unresolvedCommentCount: unresolvedByTask[t.id] ?? 0,
        referenceCount: t._count.references,
      })),
      comments,
      references,
      auditLogs,
    })
  } catch (err) {
    return handleApiError(err)
  }
}

const patchProjectSchema = z.object({
  action: z.enum(['UPDATE', 'SNAPSHOT_BASELINE']).default('UPDATE'),
  name: z.string().min(1).max(120).optional(),
  code: z.string().max(60).nullable().optional(),
  category: z.enum(['SI', 'INFRA', 'ETC']).optional(),
  description: z.string().max(500).nullable().optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  holidays: z.array(z.object({ date: z.string(), name: z.string() })).optional(),
})

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params
    const { user } = await requireProjectRole(id, 'OWNER')
    const body = await request.json()
    const parsed = patchProjectSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '잘못된 요청입니다.' }, { status: 400 })
    }

    if (parsed.data.action === 'SNAPSHOT_BASELINE') {
      await prisma.$transaction(async (tx) => {
        const tasks = await tx.wbsTask.findMany({ where: { projectId: id } })
        for (const t of tasks) {
          await tx.wbsTask.update({
            where: { id: t.id },
            data: {
              baselineStart: t.startDate,
              baselineEnd: t.endDate,
            },
          })
        }
        await tx.project.update({
          where: { id },
          data: { baselineLockedAt: new Date() },
        })
        await tx.taskAuditLog.create({
          data: {
            projectId: id,
            actorId: user.id,
            taskTitle: '전체 일정 기준선(Baseline) 스냅샷 저장',
            action: 'BASELINE_LOCK',
            fieldName: 'baseline',
            newValue: new Date().toISOString().slice(0, 10),
          },
        })
      })

      emitProjectEvent({
        type: 'project_updated',
        projectId: id,
        actorId: user.id,
        actorName: user.name,
        summary: '기준선(Baseline) 스냅샷을 갱신했습니다.',
        timestamp: new Date().toISOString(),
      })

      return NextResponse.json({ ok: true })
    }

    await prisma.project.update({
      where: { id },
      data: {
        ...(parsed.data.name ? { name: parsed.data.name.trim() } : {}),
        ...(parsed.data.code !== undefined ? { code: parsed.data.code?.trim() || null } : {}),
        ...(parsed.data.category ? { category: parsed.data.category } : {}),
        ...(parsed.data.description !== undefined
          ? { description: parsed.data.description?.trim() || null }
          : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        ...(parsed.data.holidays
          ? { holidaysJson: JSON.stringify(parsed.data.holidays) }
          : {}),
      },
    })

    if (parsed.data.holidays) {
      await recomputeAndPersistProject(id)
    }

    emitProjectEvent({
      type: 'project_updated',
      projectId: id,
      actorId: user.id,
      actorName: user.name,
      summary: '프로젝트 정보를 수정했습니다.',
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleApiError(err)
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params
    await requireProjectRole(id, 'OWNER')
    await prisma.project.delete({ where: { id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleApiError(err)
  }
}
