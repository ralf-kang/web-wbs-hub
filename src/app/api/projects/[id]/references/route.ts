import { NextResponse } from 'next/server'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { emitProjectEvent } from '@/lib/sse-bus'

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024 // 25MB

function getUploadDir(): string {
  return process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads')
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user } = await requireProjectRole(projectId, 'EDITOR')

    const contentType = request.headers.get('content-type') || ''

    if (contentType.includes('application/json')) {
      const body = await request.json()
      const taskId = String(body.taskId || '')
      const title = String(body.title || '').trim()
      const url = String(body.url || '').trim()
      const tag = String(body.tag || '기타').trim()

      if (!taskId || !title || !url) {
        return NextResponse.json({ error: '제목과 URL을 입력해주세요.' }, { status: 400 })
      }
      let safeUrl = url
      if (!/^https?:\/\//i.test(safeUrl)) {
        safeUrl = `https://${safeUrl}`
      }

      const task = await prisma.wbsTask.findFirst({
        where: { id: taskId, projectId },
        select: { id: true, wbsCode: true, title: true },
      })
      if (!task) {
        return NextResponse.json({ error: '작업을 찾을 수 없습니다.' }, { status: 404 })
      }

      const reference = await prisma.taskReference.create({
        data: {
          taskId: task.id,
          projectId,
          type: 'LINK',
          tag,
          title,
          url: safeUrl,
          createdById: user.id,
        },
        include: {
          createdBy: { select: { id: true, name: true } },
          task: { select: { id: true, wbsCode: true, title: true } },
        },
      })

      emitProjectEvent({
        type: 'reference_added',
        projectId,
        actorId: user.id,
        actorName: user.name,
        taskId: task.id,
        summary: `'${task.wbsCode}' 레퍼런스 링크 추가: ${title}`,
        timestamp: new Date().toISOString(),
      })

      return NextResponse.json({ reference }, { status: 201 })
    }

    // multipart file upload
    const formData = await request.formData()
    const file = formData.get('file')
    const taskId = String(formData.get('taskId') || '')
    const tag = String(formData.get('tag') || '산출물').trim()
    const customTitle = String(formData.get('title') || '').trim()

    if (!(file instanceof File) || !taskId) {
      return NextResponse.json({ error: '작업과 첨부파일을 확인해주세요.' }, { status: 400 })
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json({ error: '첨부파일은 25MB 이하만 업로드 가능합니다.' }, { status: 400 })
    }

    const task = await prisma.wbsTask.findFirst({
      where: { id: taskId, projectId },
      select: { id: true, wbsCode: true, title: true },
    })
    if (!task) {
      return NextResponse.json({ error: '작업을 찾을 수 없습니다.' }, { status: 404 })
    }

    const uploadDir = path.join(getUploadDir(), projectId)
    await fs.mkdir(uploadDir, { recursive: true })

    const ext = path.extname(file.name).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16)
    const storedFileName = `${crypto.randomUUID()}${ext}`
    const relativePath = path.join(projectId, storedFileName)
    const fullPath = path.join(getUploadDir(), relativePath)

    const buf = Buffer.from(await file.arrayBuffer())
    await fs.writeFile(fullPath, buf)

    const reference = await prisma.taskReference.create({
      data: {
        taskId: task.id,
        projectId,
        type: 'FILE',
        tag,
        title: customTitle || file.name,
        filePath: relativePath,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        createdById: user.id,
      },
      include: {
        createdBy: { select: { id: true, name: true } },
        task: { select: { id: true, wbsCode: true, title: true } },
      },
    })

    emitProjectEvent({
      type: 'reference_added',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId: task.id,
      summary: `'${task.wbsCode}' 파일 첨부: ${file.name}`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ reference }, { status: 201 })
  } catch (err) {
    return handleApiError(err)
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user, role } = await requireProjectRole(projectId, 'EDITOR')
    const { searchParams } = new URL(request.url)
    const refId = searchParams.get('refId')
    if (!refId) {
      return NextResponse.json({ error: 'refId가 필요합니다.' }, { status: 400 })
    }

    const existing = await prisma.taskReference.findFirst({
      where: { id: refId, projectId },
    })
    if (!existing) {
      return NextResponse.json({ error: '레퍼런스를 찾을 수 없습니다.' }, { status: 404 })
    }
    if (existing.createdById !== user.id && role !== 'OWNER') {
      return NextResponse.json({ error: '등록자 또는 PM만 삭제할 수 있습니다.' }, { status: 403 })
    }

    if (existing.type === 'FILE' && existing.filePath) {
      const fullPath = path.join(getUploadDir(), existing.filePath)
      await fs.unlink(fullPath).catch(() => {})
    }

    await prisma.taskReference.delete({ where: { id: existing.id } })

    emitProjectEvent({
      type: 'reference_deleted',
      projectId,
      actorId: user.id,
      actorName: user.name,
      taskId: existing.taskId,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleApiError(err)
  }
}
