import { NextResponse } from 'next/server'
import { requireProjectRole } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import {
  parseWbsWorkbook,
  previewWorkbook,
  type GenericColumnMapping,
} from '@/lib/xlgantt-excel'
import { importParsedWbsToProject } from '@/server/wbs-service'
import { emitProjectEvent } from '@/lib/sse-bus'

const MAX_EXCEL_BYTES = 20 * 1024 * 1024 // 20MB

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params
    const { user } = await requireProjectRole(projectId, 'EDITOR')

    const formData = await request.formData()
    const file = formData.get('file')
    if (!(file instanceof File)) {
      return NextResponse.json({ error: '엑셀 파일(.xlsx / .xlsm)을 첨부해주세요.' }, { status: 400 })
    }
    if (file.size > MAX_EXCEL_BYTES) {
      return NextResponse.json({ error: '파일 크기는 20MB 이하만 지원합니다.' }, { status: 400 })
    }

    const action = String(formData.get('action') || 'import')
    const buffer = new Uint8Array(await file.arrayBuffer())

    if (action === 'preview') {
      const preview = await previewWorkbook(buffer)
      return NextResponse.json({ preview })
    }

    const mode = formData.get('mode') === 'APPEND' ? 'APPEND' : 'REPLACE'
    const saveBaseline = formData.get('saveBaseline') !== '0'
    const mappingRaw = formData.get('mapping')
    const mapping: GenericColumnMapping | undefined =
      typeof mappingRaw === 'string' && mappingRaw.trim()
        ? (JSON.parse(mappingRaw) as GenericColumnMapping)
        : undefined

    const parsed = await parseWbsWorkbook(buffer, mapping)
    if (parsed.rows.length === 0) {
      return NextResponse.json(
        { error: '가져올 수 있는 WBS 작업 행이 없습니다. 시트와 열 매핑을 확인해주세요.' },
        { status: 400 }
      )
    }

    const { insertedCount } = await importParsedWbsToProject({
      projectId,
      actorId: user.id,
      parsed,
      mode,
      saveBaseline,
    })

    emitProjectEvent({
      type: 'tasks_updated',
      projectId,
      actorId: user.id,
      actorName: user.name,
      summary: `엑셀 WBS ${insertedCount}건 가져오기 (${parsed.format})`,
      timestamp: new Date().toISOString(),
    })

    return NextResponse.json({
      ok: true,
      format: parsed.format,
      insertedCount,
      holidaysCount: parsed.holidays.length,
      warnings: parsed.warnings,
    })
  } catch (err) {
    return handleApiError(err)
  }
}
