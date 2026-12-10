import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { recomputeAndPersistProject } from '@/server/wbs-service'
import { parseDateInput } from '@/lib/wbs-rollup'
import { emitProjectEvent } from '@/lib/sse-bus'

const createTaskSchema = z.object({
  parentId: z.string().nullable().optional(),
  insertAfterTaskId: z.string().optional(),
  title: z.string().min(1).max(200),
  assigneeName: z.string().max(120).nullable().optional(),
  deliverable: z.string().max(160).nullable().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  progress: z.number().min(0).max(100).optional(),
  weight: z.number().min(0.1).max(100).optional(),
  note: z.string().max(500).nullable().optional(),
})

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user } = await requireProjectRole(projectId, 'EDITOR')
    const body = await request.json()
    const parsed = createTaskSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '작업 정보를 확인해주세요.' }, { status: 400 })
    }

    const startDate = parseDateInput(parsed.data.startDate)
    const endDate = parseDateInput(parsed.data.endDate)

    const created = await prisma.$transaction(async (tx) => {
      const allTasks = await tx.wbsTask.findMany({
        where: { projectId },
        orderBy: { sortOrder: 'asc' },
        select: { id: true, sortOrder: true },
      })

      let insertOrder = allTasks.length
      if (parsed.data.insertAfterTaskId) {
        const idx = allTasks.findIndex((t) => t.id === parsed.data.insertAfterTaskId)
        if (idx >= 0) {
          insertOrder = idx + 1
          for (let i = idx + 1; i < allTasks.length; i++) {
            await tx.wbsTask.update({
              where: { id: allTasks[i].id },
              data: { sortOrder: i + 1 },
            })
          }
        }
      }

      const task = await tx.wbsTask.create({
        data: {
          projectId,
          parentId: parsed.data.parentId ?? null,
          sortOrder: insertOrder,
          wbsCode: '0',
          wbsLevel: 1,
          title: parsed.data.title.trim(),
          assigneeName: parsed.data.assigneeName?.trim() || null,
          deliverable: parsed.data.deliverable?.trim() || null,
          startDate,
          endDate,
          progress: parsed.data.progress ?? 0,
          weight: parsed.data.weight ?? 1,
          note: parsed.data.note?.trim() || null,
        },
      })

      await recomputeAndPersistProject(projectId, tx)

      await tx.taskAuditLog.create({
        data: {
          projectId,
          taskId: task.id,
          taskTitle: task.title,
          actorId: user.id,
          action: 'CREATE',
          fieldName: 'title',
          newValue: task.title,
        },
      })

      return task
    })

    emitProjectEvent({
      type: 'tasks_updated',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId: created.id,
      summary: `새 작업 '${created.title}' 추가`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ task: created }, { status: 201 })
  } catch (err) {
    return handleApiError(err)
  }
}
