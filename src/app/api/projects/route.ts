import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireUser } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { importParsedWbsToProject, seedProjectFromTemplate } from '@/server/wbs-service'
import { computeDelayDays, type TaskStatusValue } from '@/lib/wbs-rollup'
import { parseWbsWorkbook } from '@/lib/xlgantt-excel'

export async function GET() {
  try {
    const user = await requireUser()

    const projects = await prisma.project.findMany({
      where:
        user.systemRole === 'ADMIN'
          ? {}
          : { members: { some: { userId: user.id } } },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
      include: {
        members: {
          include: {
            user: { select: { id: true, name: true, email: true, department: true } },
          },
        },
        tasks: {
          select: {
            id: true,
            isSummary: true,
            wbsLevel: true,
            baselineEnd: true,
            endDate: true,
            progress: true,
            plannedProgress: true,
            status: true,
          },
        },
        _count: {
          select: {
            comments: { where: { isResolved: false } },
            references: true,
          },
        },
      },
    })

    const result = projects.map((p) => {
      const leafTasks = p.tasks.filter((t) => !t.isSummary)
      const rootTasks = p.tasks.filter((t) => t.wbsLevel === 1)
      const avgProgress =
        rootTasks.length > 0
          ? Math.round((rootTasks.reduce((s, t) => s + t.progress, 0) / rootTasks.length) * 10) / 10
          : 0
      const avgPlanned =
        rootTasks.length > 0
          ? Math.round((rootTasks.reduce((s, t) => s + t.plannedProgress, 0) / rootTasks.length) * 10) / 10
          : 0
      const delayedCount = leafTasks.filter(
        (t) => computeDelayDays(t.baselineEnd, t.endDate, t.progress, t.status as TaskStatusValue) > 0
      ).length
      const myMembership = p.members.find((m) => m.userId === user.id)

      return {
        id: p.id,
        name: p.name,
        code: p.code,
        category: p.category,
        description: p.description,
        status: p.status,
        startDate: p.startDate,
        endDate: p.endDate,
        baselineLockedAt: p.baselineLockedAt,
        updatedAt: p.updatedAt,
        myRole: myMembership?.role ?? (user.systemRole === 'ADMIN' ? 'OWNER' : 'VIEWER'),
        memberCount: p.members.length,
        taskCount: leafTasks.length,
        totalRowCount: p.tasks.length,
        delayedCount,
        unresolvedComments: p._count.comments,
        referenceCount: p._count.references,
        progress: avgProgress,
        plannedProgress: avgPlanned,
      }
    })

    return NextResponse.json({ projects: result })
  } catch (err) {
    return handleApiError(err)
  }
}

const createProjectSchema = z.object({
  name: z.string().min(1).max(120),
  code: z.string().max(60).optional(),
  category: z.enum(['SI', 'INFRA', 'ETC']).default('INFRA'),
  description: z.string().max(500).optional(),
  applyTemplate: z.boolean().default(true),
})

export async function POST(request: Request) {
  try {
    const user = await requireUser()
    const contentType = request.headers.get('content-type') || ''

    if (contentType.includes('multipart/form-data')) {
      const fd = await request.formData()
      const file = fd.get('file')
      const rawName = String(fd.get('name') || '').trim()
      const code = String(fd.get('code') || '').trim()
      const categoryRaw = String(fd.get('category') || 'INFRA')
      const category = (['SI', 'INFRA', 'ETC'].includes(categoryRaw) ? categoryRaw : 'INFRA') as
        | 'SI'
        | 'INFRA'
        | 'ETC'
      const description = String(fd.get('description') || '').trim()
      const applyTemplate = fd.get('applyTemplate') !== '0'

      if (!rawName && !(file instanceof File)) {
        return NextResponse.json({ error: '프로젝트명을 입력해주세요.' }, { status: 400 })
      }

      let parsedExcel = null
      if (file instanceof File && file.size > 0) {
        const buffer = new Uint8Array(await file.arrayBuffer())
        parsedExcel = await parseWbsWorkbook(buffer)
        if (parsedExcel.rows.length === 0) {
          return NextResponse.json(
            { error: '엑셀 파일에서 WBS 작업을 찾을 수 없습니다. 표준 양식 또는 XLGantt 파일을 확인해주세요.' },
            { status: 400 }
          )
        }
      }

      const fallbackName =
        file instanceof File ? file.name.replace(/\.(xlsx|xlsm)$/i, '') : '새 WBS 프로젝트'
      const projectName = rawName || parsedExcel?.projectTitle || fallbackName

      const project = await prisma.project.create({
        data: {
          name: projectName,
          code: code || null,
          category,
          description: description || null,
          createdById: user.id,
          members: {
            create: {
              userId: user.id,
              role: 'OWNER',
            },
          },
        },
      })

      if (parsedExcel) {
        await importParsedWbsToProject({
          projectId: project.id,
          actorId: user.id,
          parsed: parsedExcel,
          mode: 'REPLACE',
          saveBaseline: true,
        })
      } else if (applyTemplate && category !== 'ETC') {
        await seedProjectFromTemplate(project.id, category)
      }

      return NextResponse.json({ project }, { status: 201 })
    }

    const body = await request.json()
    const parsed = createProjectSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: '프로젝트명을 입력해주세요.' }, { status: 400 })
    }

    const project = await prisma.project.create({
      data: {
        name: parsed.data.name.trim(),
        code: parsed.data.code?.trim() || null,
        category: parsed.data.category,
        description: parsed.data.description?.trim() || null,
        createdById: user.id,
        members: {
          create: {
            userId: user.id,
            role: 'OWNER',
          },
        },
      },
    })

    if (parsed.data.applyTemplate && parsed.data.category !== 'ETC') {
      await seedProjectFromTemplate(project.id, parsed.data.category)
    }

    return NextResponse.json({ project }, { status: 201 })
  } catch (err) {
    return handleApiError(err)
  }
}
