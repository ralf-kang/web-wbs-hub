import 'server-only'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import {
  parseHolidaysJson,
  recomputeWbsTree,
  type TaskStatusValue,
} from '@/lib/wbs-rollup'
import type { ParsedWorkbookResult } from '@/lib/xlgantt-excel'
import { buildTemplateDates, INFRA_TEMPLATE, SI_TEMPLATE } from '@/lib/wbs-templates'

export async function recomputeAndPersistProject(
  projectId: string,
  tx?: Prisma.TransactionClient
): Promise<void> {
  const db = tx ?? prisma
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, holidaysJson: true },
  })
  if (!project) return

  const holidays = parseHolidaysJson(project.holidaysJson)
  const tasks = await db.wbsTask.findMany({
    where: { projectId },
    orderBy: { sortOrder: 'asc' },
  })

  if (tasks.length === 0) {
    await db.project.update({
      where: { id: projectId },
      data: { startDate: null, endDate: null },
    })
    return
  }

  const computed = recomputeWbsTree(
    tasks.map((t) => ({
      id: t.id,
      parentId: t.parentId,
      sortOrder: t.sortOrder,
      title: t.title,
      startDate: t.startDate,
      endDate: t.endDate,
      baselineStart: t.baselineStart,
      baselineEnd: t.baselineEnd,
      actualStart: t.actualStart,
      actualEnd: t.actualEnd,
      totalWorkload: t.totalWorkload,
      weight: t.weight,
      progress: t.progress,
      status: t.status as TaskStatusValue,
    })),
    holidays
  )

  for (const t of tasks) {
    const c = computed.get(t.id)
    if (!c) continue
    await db.wbsTask.update({
      where: { id: t.id },
      data: {
        wbsCode: c.wbsCode,
        wbsLevel: c.wbsLevel,
        isSummary: c.isSummary,
        startDate: c.startDate,
        endDate: c.endDate,
        baselineStart: c.baselineStart,
        baselineEnd: c.baselineEnd,
        actualStart: c.actualStart,
        actualEnd: c.actualEnd,
        totalDays: c.totalDays,
        totalWorkload: c.totalWorkload,
        plannedProgress: c.plannedProgress,
        progress: c.progress,
        status: c.status,
      },
    })
  }

  const roots = Array.from(computed.values()).filter((c) => c.wbsLevel === 1)
  const startDates = roots.map((r) => r.startDate).filter((d): d is Date => d !== null)
  const endDates = roots.map((r) => r.endDate).filter((d): d is Date => d !== null)

  await db.project.update({
    where: { id: projectId },
    data: {
      startDate: startDates.length > 0 ? new Date(Math.min(...startDates.map((d) => d.getTime()))) : null,
      endDate: endDates.length > 0 ? new Date(Math.max(...endDates.map((d) => d.getTime()))) : null,
    },
  })
}

export async function seedProjectFromTemplate(
  projectId: string,
  category: 'SI' | 'INFRA' | 'ETC'
): Promise<void> {
  if (category === 'ETC') return
  const template = category === 'SI' ? SI_TEMPLATE : INFRA_TEMPLATE
  const baseDate = new Date()
  const keyToId = new Map<string, string>()

  await prisma.$transaction(async (tx) => {
    for (let idx = 0; idx < template.length; idx++) {
      const item = template[idx]
      const parentId = item.parentKey ? (keyToId.get(item.parentKey) ?? null) : null
      const { startDate, endDate } = buildTemplateDates(item, baseDate)
      const created = await tx.wbsTask.create({
        data: {
          projectId,
          parentId,
          sortOrder: idx,
          wbsCode: item.key,
          wbsLevel: item.key.split('.').length,
          isSummary: item.parentKey === null,
          title: item.title,
          assigneeName: item.assigneeName ?? null,
          deliverable: item.deliverable ?? null,
          baselineStart: startDate,
          baselineEnd: endDate,
          startDate,
          endDate,
          weight: item.weight ?? 1,
          progress: 0,
        },
      })
      keyToId.set(item.key, created.id)
    }
    await recomputeAndPersistProject(projectId, tx)
  })
}

export async function importParsedWbsToProject(params: {
  projectId: string
  actorId: string
  parsed: ParsedWorkbookResult
  mode: 'REPLACE' | 'APPEND'
  saveBaseline: boolean
}): Promise<{ insertedCount: number }> {
  const { projectId, actorId, parsed, mode, saveBaseline } = params

  await prisma.$transaction(async (tx) => {
    if (mode === 'REPLACE') {
      await tx.wbsTask.deleteMany({ where: { projectId } })
    }

    const existingCount = mode === 'APPEND'
      ? await tx.wbsTask.count({ where: { projectId } })
      : 0

    if (parsed.holidays.length > 0) {
      await tx.project.update({
        where: { id: projectId },
        data: {
          holidaysJson: JSON.stringify(parsed.holidays),
          ...(saveBaseline ? { baselineLockedAt: new Date() } : {}),
        },
      })
    } else if (saveBaseline) {
      await tx.project.update({
        where: { id: projectId },
        data: { baselineLockedAt: new Date() },
      })
    }

    const tempToRealId = new Map<string, string>()
    for (let i = 0; i < parsed.rows.length; i++) {
      const row = parsed.rows[i]
      const parentId = row.parentTempId ? (tempToRealId.get(row.parentTempId) ?? null) : null
      const created = await tx.wbsTask.create({
        data: {
          projectId,
          parentId,
          sortOrder: existingCount + i,
          wbsCode: row.wbsCode,
          wbsLevel: row.wbsLevel,
          isSummary: row.isSummary,
          title: row.title,
          note: row.note,
          assigneeName: row.assigneeName,
          deliverable: row.deliverable,
          calendarName: row.calendarName ?? '표준캘린더',
          baselineStart: saveBaseline ? row.startDate : null,
          baselineEnd: saveBaseline ? row.endDate : null,
          startDate: row.startDate,
          endDate: row.endDate,
          actualStart: row.actualStart,
          actualEnd: row.actualEnd,
          totalWorkload: row.totalWorkload,
          weight: row.weight,
          progress: row.progress,
          status: row.status ?? (row.progress >= 100 ? 'DONE' : row.progress > 0 ? 'IN_PROGRESS' : 'TODO'),
        },
      })
      tempToRealId.set(row.tempId, created.id)
    }

    await recomputeAndPersistProject(projectId, tx)

    await tx.taskAuditLog.create({
      data: {
        projectId,
        actorId,
        taskTitle: `엑셀 WBS 일괄 가져오기 (${parsed.format})`,
        action: 'IMPORT',
        fieldName: 'wbs_tasks',
        newValue: `${parsed.rows.length}건 (${mode})`,
        reason: parsed.projectTitle ? `원본 제목: ${parsed.projectTitle}` : null,
      },
    })
  })

  return { insertedCount: parsed.rows.length }
}
