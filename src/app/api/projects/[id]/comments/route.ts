import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { emitProjectEvent } from '@/lib/sse-bus'

const createCommentSchema = z.object({
  taskId: z.string().min(1),
  parentCommentId: z.string().nullable().optional(),
  body: z.string().min(1).max(3000),
  mentions: z.array(z.string()).optional(),
})

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user } = await requireProjectRole(projectId, 'COMMENTER')
    const raw = await request.json()
    const parsed = createCommentSchema.safeParse(raw)
    if (!parsed.success) {
      return NextResponse.json({ error: '코멘트 내용을 입력해주세요.' }, { status: 400 })
    }

    const task = await prisma.wbsTask.findFirst({
      where: { id: parsed.data.taskId, projectId },
      select: { id: true, title: true, wbsCode: true },
    })
    if (!task) {
      return NextResponse.json({ error: '작업을 찾을 수 없습니다.' }, { status: 404 })
    }

    const comment = await prisma.taskComment.create({
      data: {
        taskId: task.id,
        projectId,
        parentCommentId: parsed.data.parentCommentId ?? null,
        authorId: user.id,
        body: parsed.data.body.trim(),
        mentionsJson: JSON.stringify(parsed.data.mentions ?? []),
      },
      include: {
        author: { select: { id: true, name: true, department: true } },
        resolvedBy: { select: { id: true, name: true } },
      },
    })

    emitProjectEvent({
      type: 'comment_added',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId: task.id,
      summary: `'${task.wbsCode} ${task.title}'에 새 코멘트`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ comment }, { status: 201 })
  } catch (err) {
    return handleApiError(err)
  }
}

const patchCommentSchema = z.object({
  commentId: z.string().min(1),
  isResolved: z.boolean().optional(),
  body: z.string().min(1).max(3000).optional(),
})

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user, role } = await requireProjectRole(projectId, 'COMMENTER')
    const raw = await request.json()
    const parsed = patchCommentSchema.safeParse(raw)
    if (!parsed.success) {
      return NextResponse.json({ error: '잘못된 요청입니다.' }, { status: 400 })
    }

    const existing = await prisma.taskComment.findFirst({
      where: { id: parsed.data.commentId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: '코멘트를 찾을 수 없습니다.' }, { status: 404 })
    }

    if (parsed.data.body !== undefined && existing.authorId !== user.id && role !== 'OWNER') {
      return NextResponse.json({ error: '본인 코멘트만 수정할 수 있습니다.' }, { status: 403 })
    }

    const updated = await prisma.taskComment.update({
      where: { id: existing.id },
      data: {
        ...(parsed.data.body !== undefined ? { body: parsed.data.body.trim() } : {}),
        ...(parsed.data.isResolved !== undefined
          ? {
              isResolved: parsed.data.isResolved,
              resolvedById: parsed.data.isResolved ? user.id : null,
              resolvedAt: parsed.data.isResolved ? new Date() : null,
            }
          : {}),
      },
      include: {
        author: { select: { id: true, name: true, department: true } },
        resolvedBy: { select: { id: true, name: true } },
      },
    })

    emitProjectEvent({
      type: 'comment_updated',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId: existing.taskId,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ comment: updated })
  } catch (err) {
    return handleApiError(err)
  }
}
