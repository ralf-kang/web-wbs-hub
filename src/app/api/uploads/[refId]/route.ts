import { NextResponse } from 'next/server'
import fs from 'node:fs/promises'
import path from 'node:path'
import { prisma } from '@/lib/prisma'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'

function getUploadDir(): string {
  return process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads')
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ refId: string }> }
) {
  try {
    const { refId } = await context.params
    const ref = await prisma.taskReference.findUnique({
      where: { id: refId },
    })
    if (!ref || ref.type !== 'FILE' || !ref.filePath) {
      return NextResponse.json({ error: '파일을 찾을 수 없습니다.' }, { status: 404 })
    }

    await requireProjectRole(ref.projectId, 'VIEWER')

    const baseDir = path.resolve(getUploadDir())
    const fullPath = path.resolve(baseDir, ref.filePath)
    if (!fullPath.startsWith(baseDir)) {
      return NextResponse.json({ error: '잘못된 파일 경로입니다.' }, { status: 403 })
    }

    const fileBuf = await fs.readFile(fullPath).catch(() => null)
    if (!fileBuf) {
      return NextResponse.json({ error: '저장된 파일이 존재하지 않습니다.' }, { status: 404 })
    }

    const mime = ref.mimeType || 'application/octet-stream'
    const isInline = mime.startsWith('image/') || mime === 'application/pdf' || mime.startsWith('text/')
    const disposition = isInline ? 'inline' : 'attachment'
    const filename = ref.fileName || 'attachment'

    return new NextResponse(new Uint8Array(fileBuf), {
      headers: {
        'Content-Type': mime,
        'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (err) {
    return handleApiError(err)
  }
}
