import { NextResponse } from 'next/server'
import { requireUser } from '@/server/auth-guard'
import { handleApiError } from '@/server/api-utils'
import { generateWbsTemplateXlsx } from '@/lib/xlgantt-excel'

export async function GET() {
  try {
    await requireUser()
    const buffer = await generateWbsTemplateXlsx()
    const fileName = 'WBS_표준양식.xlsx'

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
