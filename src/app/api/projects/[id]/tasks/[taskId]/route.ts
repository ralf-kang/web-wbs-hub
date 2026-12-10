import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { recomputeAndPersistProject } from '@/server/wbs-service'
import { parseDateInput, toIsoDate } from '@/lib/wbs-rollup'
import { emitProjectEvent } from '@/lib/sse-bus'

const patchTaskSchema = z.object({
  expectedVersion: z.number().int().optional(),
  action: z.enum(['UPDATE', 'INDENT', 'OUTDENT', 'MOVE_UP', 'MOVE_DOWN']).default('UPDATE'),
  title: z.string().min(1).max(200).optional(),
  assigneeName: z.string().max(120).nullable().optional(),
  deliverable: z.string().max(160).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  status: z.enum(['TODO', 'IN_PROGRESS', 'DONE', 'DELAYED', 'HOLD']).optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  actualStart: z.string().nullable().optional(),
  actualEnd: z.string().nullable().optional(),
  progress: z.number().min(0).max(100).optional(),
  weight: z.number().min(0.1).max(100).optional(),
  totalWorkload: z.number().min(0).max(10000).optional(),
  reason: z.string().max(300).optional(),
})

const FIELD_LABELS: Record<string, string> = {
  title: '작업명',
  assigneeName: '담당자',
  deliverable: '산출물',
  note: '비고',
  status: '상태',
  startDate: '시작일',
  endDate: '완료일',
  actualStart: '실제시작일',
  actualEnd: '실제완료일',
  progress: '실적(%)',
  weight: '가중치',
  totalWorkload: '총작업량',
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; taskId: string }> }
) {
  try {
    const { id: projectId, taskId } = await context.params
    const { user } = await requireProjectRole(projectId, 'EDITOR')
    const body = await request.json()
    const parsed = patchTaskSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '입력값이 올바르지 않습니다.' }, { status: 400 })
    }

    const existing = await prisma.wbsTask.findFirst({
      where: { id: taskId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: '작업을 찾을 수 없습니다.' }, { status: 404 })
    }

    if (
      parsed.data.expectedVersion !== undefined &&
      existing.version !== parsed.data.expectedVersion
    ) {
      return NextResponse.json(
        { error: '다른 참여자가 방금 이 작업을 수정했습니다. 최신 상태로 새로고침 후 다시 시도해주세요.' },
        { status: 409 }
      )
    }

    const action = parsed.data.action

    if (action === 'INDENT' || action === 'OUTDENT' || action === 'MOVE_UP' || action === 'MOVE_DOWN') {
      await prisma.$transaction(async (tx) => {
        const tasks = await tx.wbsTask.findMany({
          where: { projectId },
          orderBy: { sortOrder: 'asc' },
        })
        const idx = tasks.findIndex((t) => t.id === taskId)
        if (idx < 0) return

        if (action === 'INDENT') {
          // 같은 부모를 가진 직전 형제를 찾아 그 자식으로 편입
          for (let i = idx - 1; i >= 0; i--) {
            if (tasks[i].parentId === existing.parentId) {
              await tx.wbsTask.update({
                where: { id: taskId },
                data: { parentId: tasks[i].id, version: { increment: 1 } },
              })
              break
            }
          }
        } else if (action === 'OUTDENT') {
          if (existing.parentId) {
            const parent = tasks.find((t) => t.id === existing.parentId)
            await tx.wbsTask.update({
              where: { id: taskId },
              data: { parentId: parent?.parentId ?? null, version: { increment: 1 } },
            })
          }
        } else if (action === 'MOVE_UP' || action === 'MOVE_DOWN') {
          const siblings = tasks.filter((t) => t.parentId === existing.parentId)
          const sibIdx = siblings.findIndex((t) => t.id === taskId)
          const targetSibIdx = action === 'MOVE_UP' ? sibIdx - 1 : sibIdx + 1
          if (targetSibIdx >= 0 && targetSibIdx < siblings.length) {
            const swapWith = siblings[targetSibIdx]
            await tx.wbsTask.update({
              where: { id: existing.id },
              data: { sortOrder: swapWith.sortOrder, version: { increment: 1 } },
            })
            await tx.wbsTask.update({
              where: { id: swapWith.id },
              data: { sortOrder: existing.sortOrder, version: { increment: 1 } },
            })
          }
        }

        await recomputeAndPersistProject(projectId, tx)
        await tx.taskAuditLog.create({
          data: {
            projectId,
            taskId: existing.id,
            taskWbsCode: existing.wbsCode,
            taskTitle: existing.title,
            actorId: user.id,
            action: 'UPDATE',
            fieldName: '계층/순서',
            newValue: action,
          },
        })
      })

      emitProjectEvent({
        type: 'tasks_updated',
        projectId,
        actorId: user.id,
        actorName: user.name,
        taskId,
        summary: `'${existing.title}' 계층/순서 변경`,
        timestamp: new Date().toISOString(),
      })

      return NextResponse.json({ ok: true })
    }

    const updateData: Record<string, unknown> = {}
    const diffs: { field: string; oldVal: string | null; newVal: string | null }[] = []

    const track = (field: string, oldVal: string | null, newVal: string | null) => {
      if ((oldVal ?? '') !== (newVal ?? '')) {
        diffs.push({ field, oldVal, newVal })
      }
    }

    if (parsed.data.title !== undefined) {
      const next = parsed.data.title.trim()
      track('title', existing.title, next)
      updateData.title = next
    }
    if (parsed.data.assigneeName !== undefined) {
      const next = parsed.data.assigneeName?.trim() || null
      track('assigneeName', existing.assigneeName, next)
      updateData.assigneeName = next
    }
    if (parsed.data.deliverable !== undefined) {
      const next = parsed.data.deliverable?.trim() || null
      track('deliverable', existing.deliverable, next)
      updateData.deliverable = next
    }
    if (parsed.data.note !== undefined) {
      const next = parsed.data.note?.trim() || null
      track('note', existing.note, next)
      updateData.note = next
    }
    if (parsed.data.status !== undefined) {
      track('status', existing.status, parsed.data.status)
      updateData.status = parsed.data.status
    }
    if (parsed.data.startDate !== undefined) {
      const d = parseDateInput(parsed.data.startDate)
      track('startDate', toIsoDate(existing.startDate), toIsoDate(d))
      updateData.startDate = d
    }
    if (parsed.data.endDate !== undefined) {
      const d = parseDateInput(parsed.data.endDate)
      track('endDate', toIsoDate(existing.endDate), toIsoDate(d))
      updateData.endDate = d
    }
    if (parsed.data.actualStart !== undefined) {
      const d = parseDateInput(parsed.data.actualStart)
      track('actualStart', toIsoDate(existing.actualStart), toIsoDate(d))
      updateData.actualStart = d
    }
    if (parsed.data.actualEnd !== undefined) {
      const d = parseDateInput(parsed.data.actualEnd)
      track('actualEnd', toIsoDate(existing.actualEnd), toIsoDate(d))
      updateData.actualEnd = d
    }
    if (parsed.data.progress !== undefined) {
      const next = Math.min(100, Math.max(0, Math.round(parsed.data.progress * 10) / 10))
      track('progress', `${existing.progress}%`, `${next}%`)
      updateData.progress = next
    }
    if (parsed.data.weight !== undefined) {
      track('weight', String(existing.weight), String(parsed.data.weight))
      updateData.weight = parsed.data.weight
    }
    if (parsed.data.totalWorkload !== undefined) {
      track('totalWorkload', String(existing.totalWorkload), String(parsed.data.totalWorkload))
      updateData.totalWorkload = parsed.data.totalWorkload
    }

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ ok: true })
    }

    await prisma.$transaction(async (tx) => {
      await tx.wbsTask.update({
        where: { id: taskId },
        data: {
          ...updateData,
          version: { increment: 1 },
        },
      })

      await recomputeAndPersistProject(projectId, tx)

      for (const diff of diffs) {
        await tx.taskAuditLog.create({
          data: {
            projectId,
            taskId: existing.id,
            taskWbsCode: existing.wbsCode,
            taskTitle: (updateData.title as string) ?? existing.title,
            actorId: user.id,
            action: 'UPDATE',
            fieldName: FIELD_LABELS[diff.field] ?? diff.field,
            oldValue: diff.oldVal,
            newValue: diff.newVal,
            reason: parsed.data.reason?.trim() || null,
          },
        })
      }
    })

    emitProjectEvent({
      type: 'tasks_updated',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId,
      summary: `'${existing.title}' 수정 (${diffs.map((d) => FIELD_LABELS[d.field] ?? d.field).join(', ')})`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleApiError(err)
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; taskId: string }> }
) {
  try {
    const { id: projectId, taskId } = await context.params
    const { user } = await requireProjectRole(projectId, 'EDITOR')

    const allTasks = await prisma.wbsTask.findMany({
      where: { projectId },
      select: { id: true, parentId: true, wbsCode: true, title: true },
    })
    const target = allTasks.find((t) => t.id === taskId)
    if (!target) {
      return NextResponse.json({ error: '작업을 찾을 수 없습니다.' }, { status: 404 })
    }

    // 하위 자손까지 모두 수집
    const toDelete = new Set<string>([taskId])
    let added = true
    while (added) {
      added = false
      for (const t of allTasks) {
        if (t.parentId && toDelete.has(t.parentId) && !toDelete.has(t.id)) {
          toDelete.add(t.id)
          added = true
        }
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.wbsTask.deleteMany({
        where: { id: { in: Array.from(toDelete) } },
      })
      await recomputeAndPersistProject(projectId, tx)
      await tx.taskAuditLog.create({
        data: {
          projectId,
          taskWbsCode: target.wbsCode,
          taskTitle: target.title,
          actorId: user.id,
          action: 'DELETE',
          fieldName: 'task',
          oldValue: `${target.wbsCode} ${target.title} (하위 포함 ${toDelete.size}건)`,
        },
      })
    })

    emitProjectEvent({
      type: 'tasks_updated',
      projectId,
      actorId: user.id,
      actorName: user.name,
      summary: `'${target.title}' 삭제 (${toDelete.size}건)`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ ok: true, deletedCount: toDelete.size })
  } catch (err) {
    return handleApiError(err)
  }
}
