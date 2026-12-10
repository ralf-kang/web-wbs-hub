import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { exportWbsToXlsx } from '@/lib/xlgantt-excel'
import type { TaskStatusValue } from '@/lib/wbs-rollup'

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    await requireProjectRole(projectId, 'VIEWER')

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, name: true, code: true },
    })
    if (!project) {
      return NextResponse.json({ error: '프로젝트를 찾을 수 없습니다.' }, { status: 404 })
    }

    const [tasks, comments, references] = await Promise.all([
      prisma.wbsTask.findMany({
        where: { projectId },
        orderBy: { sortOrder: 'asc' },
        include: {
          _count: { select: { comments: true, references: true } },
        },
      }),
      prisma.taskComment.findMany({
        where: { projectId },
        orderBy: { createdAt: 'asc' },
        include: {
          author: { select: { name: true } },
          task: { select: { wbsCode: true, title: true } },
        },
      }),
      prisma.taskReference.findMany({
        where: { projectId },
        orderBy: { createdAt: 'desc' },
        include: {
          createdBy: { select: { name: true } },
          task: { select: { wbsCode: true, title: true } },
        },
      }),
    ])

    const buffer = await exportWbsToXlsx({
      projectName: project.name,
      projectCode: project.code,
      tasks: tasks.map((t) => ({
        wbsCode: t.wbsCode,
        wbsLevel: t.wbsLevel,
        isSummary: t.isSummary,
        title: t.title,
        note: t.note,
        assigneeName: t.assigneeName,
        deliverable: t.deliverable,
        status: t.status as TaskStatusValue,
        baselineStart: t.baselineStart,
        baselineEnd: t.baselineEnd,
        startDate: t.startDate,
        endDate: t.endDate,
        actualStart: t.actualStart,
        actualEnd: t.actualEnd,
        totalDays: t.totalDays,
        totalWorkload: t.totalWorkload,
        weight: t.weight,
        plannedProgress: t.plannedProgress,
        progress: t.progress,
        commentCount: t._count.comments,
        referenceCount: t._count.references,
      })),
      comments: comments.map((c) => ({
        wbsCode: c.task.wbsCode,
        taskTitle: c.task.title,
        authorName: c.author.name,
        body: c.body,
        isResolved: c.isResolved,
        createdAt: c.createdAt,
      })),
      references: references.map((r) => ({
        wbsCode: r.task.wbsCode,
        taskTitle: r.task.title,
        tag: r.tag,
        type: r.type,
        title: r.title,
        target: r.type === 'LINK' ? r.url ?? '' : r.fileName ?? '',
        createdByName: r.createdBy.name,
        createdAt: r.createdAt,
      })),
    })

    const safeName = (project.code || project.name).replace(/[^a-zA-Z0-9가-힣_-]+/g, '_')
    const fileName = `WBS_${safeName}_${new Date().toISOString().slice(0, 10)}.xlsx`

    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      },
    })
  } catch (err) {
    return handleApiError(err)
  }
}
