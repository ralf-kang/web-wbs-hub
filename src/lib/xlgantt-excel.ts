import ExcelJS from 'exceljs'
import {
  computeDelayDays,
  parseDateInput,
  toIsoDate,
  type HolidayItem,
  type TaskStatusValue,
} from './wbs-rollup'

export interface ParsedWbsRow {
  tempId: string
  parentTempId: string | null
  sortOrder: number
  wbsCode: string
  wbsLevel: number
  isSummary: boolean
  title: string
  note: string | null
  assigneeName: string | null
  deliverable: string | null
  calendarName: string | null
  startDate: Date | null
  endDate: Date | null
  actualStart: Date | null
  actualEnd: Date | null
  totalWorkload: number
  weight: number
  progress: number
  status?: TaskStatusValue
}

export type DetectedWorkbookFormat = 'XLGANTT' | 'WBS_HUB_TEMPLATE' | 'WBS_HUB_EXPORT' | 'GENERIC'

export interface ParsedWorkbookResult {
  format: DetectedWorkbookFormat
  projectTitle: string | null
  holidays: HolidayItem[]
  rows: ParsedWbsRow[]
  warnings: string[]
}

export interface WorkbookPreview {
  sheets: {
    name: string
    rowCount: number
    sampleRows: string[][]
  }[]
  detectedXlGantt: boolean
  detectedFormat: DetectedWorkbookFormat
  detectedRowCount: number
}

export interface GenericColumnMapping {
  sheetName: string
  headerRow: number // 1-based
  wbsCodeCol?: number // 1-based
  titleCol: number // 1-based
  assigneeCol?: number
  deliverableCol?: number
  startDateCol?: number
  endDateCol?: number
  actualStartCol?: number
  actualEndCol?: number
  progressCol?: number
  noteCol?: number
}

function cellToText(cell: ExcelJS.Cell): string {
  const v = cell.value
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return toIsoDate(v) ?? ''
  if (typeof v === 'object') {
    if ('result' in v && v.result !== undefined && v.result !== null) {
      if (v.result instanceof Date) return toIsoDate(v.result) ?? ''
      return String(v.result).trim()
    }
    if ('richText' in v && Array.isArray(v.richText)) {
      return v.richText.map((t) => t.text).join('').trim()
    }
    if ('text' in v && typeof v.text === 'string') {
      return v.text.trim()
    }
    return ''
  }
  return String(v).trim()
}

function cellToNumber(cell: ExcelJS.Cell, fallback = 0): number {
  const v = cell.value
  if (v === null || v === undefined) return fallback
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback
  if (typeof v === 'object' && 'result' in v && typeof v.result === 'number') {
    return Number.isFinite(v.result) ? v.result : fallback
  }
  const raw = cellToText(cell).replace(/[% ,]/g, '')
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function cellToDate(cell: ExcelJS.Cell): Date | null {
  const v = cell.value
  if (!v) return null
  if (v instanceof Date) return parseDateInput(v)
  if (typeof v === 'object' && 'result' in v && v.result) {
    if (v.result instanceof Date) return parseDateInput(v.result)
    if (typeof v.result === 'string') return parseDateInput(v.result)
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    // Excel serial date
    const epoch = new Date(Date.UTC(1899, 11, 30))
    epoch.setUTCDate(epoch.getUTCDate() + Math.floor(v))
    return epoch
  }
  return parseDateInput(cellToText(cell))
}

function normalizeProgress(raw: number, rawText: string): number {
  if (!Number.isFinite(raw)) return 0
  // XLGantt stores 0..1 fraction (e.g. 0.4545 for 45.45%, 1 for 100%)
  if (raw > 0 && raw <= 1 && !rawText.includes('%')) {
    return Math.round(raw * 1000) / 10
  }
  if (raw > 0 && raw <= 1 && rawText.includes('%')) {
    return Math.round(raw * 1000) / 10
  }
  return Math.min(100, Math.max(0, Math.round(raw * 10) / 10))
}

function parseStatusLabel(raw: string): TaskStatusValue | undefined {
  const v = raw.trim().toUpperCase()
  if (!v) return undefined
  if (v === 'TODO' || v === '대기') return 'TODO'
  if (v === 'IN_PROGRESS' || v === '진행중' || v === '진행') return 'IN_PROGRESS'
  if (v === 'DONE' || v === '완료') return 'DONE'
  if (v === 'DELAYED' || v === '지연') return 'DELAYED'
  if (v === 'HOLD' || v === '보류') return 'HOLD'
  return undefined
}

function parseXlGanttHolidays(wb: ExcelJS.Workbook): HolidayItem[] {
  const cal = wb.getWorksheet('Calendar')
  if (!cal) return []
  const holidays: HolidayItem[] = []
  for (let r = 2; r <= cal.rowCount; r++) {
    const c1 = cal.getRow(r).getCell(1)
    const c2 = cal.getRow(r).getCell(2)
    // 표준 양식(A: 날짜, B: 휴무일명) 또는 XLGantt(A: 휴무일명, B: 날짜) 모두 지원
    const dateFromC1 = cellToDate(c1)
    const dateFromC2 = cellToDate(c2)
    if (dateFromC1) {
      const iso = toIsoDate(dateFromC1)
      if (iso) holidays.push({ date: iso, name: cellToText(c2) || '휴무일' })
    } else if (dateFromC2) {
      const iso = toIsoDate(dateFromC2)
      if (iso) holidays.push({ date: iso, name: cellToText(c1) || '휴무일' })
    }
  }
  return holidays
}

function isXlGanttSchedule(ws: ExcelJS.Worksheet): boolean {
  const r3 = ws.getRow(3)
  const c2 = cellToText(r3.getCell(2)).toLowerCase()
  const c3 = cellToText(r3.getCell(3)).toLowerCase()
  const c4 = cellToText(r3.getCell(4)).toLowerCase()
  return (
    (c2 === 'task_group' && c3 === 'wbs_level') ||
    (c3 === 'wbs_level' && c4 === 'wbs')
  )
}

function isWbsHubTemplate(ws: ExcelJS.Worksheet): boolean {
  const r3 = ws.getRow(3)
  const c1 = cellToText(r3.getCell(1)).replace('*', '').trim().toUpperCase()
  const c2 = cellToText(r3.getCell(2)).replace('*', '').trim()
  return c1 === 'WBS' && c2 === '작업명'
}

function isWbsHubExport(ws: ExcelJS.Worksheet): boolean {
  const r3 = ws.getRow(3)
  const c1 = cellToText(r3.getCell(1)).trim()
  const c2 = cellToText(r3.getCell(2)).trim()
  const c3 = cellToText(r3.getCell(3)).trim().toUpperCase()
  const c4 = cellToText(r3.getCell(4)).trim()
  return c1 === '구분' && c2 === '레벨' && c3 === 'WBS' && c4 === '작업명'
}

function detectSheetFormat(wb: ExcelJS.Workbook): {
  format: DetectedWorkbookFormat
  sheet: ExcelJS.Worksheet | undefined
} {
  const schedule = wb.getWorksheet('Schedule') ?? wb.worksheets[0]
  if (schedule) {
    if (isXlGanttSchedule(schedule)) return { format: 'XLGANTT', sheet: schedule }
    if (isWbsHubTemplate(schedule)) return { format: 'WBS_HUB_TEMPLATE', sheet: schedule }
    if (isWbsHubExport(schedule)) return { format: 'WBS_HUB_EXPORT', sheet: schedule }
  }
  for (const ws of wb.worksheets) {
    if (isXlGanttSchedule(ws)) return { format: 'XLGANTT', sheet: ws }
    if (isWbsHubTemplate(ws)) return { format: 'WBS_HUB_TEMPLATE', sheet: ws }
    if (isWbsHubExport(ws)) return { format: 'WBS_HUB_EXPORT', sheet: ws }
  }
  return { format: 'GENERIC', sheet: schedule }
}

function parseXlGanttSchedule(wb: ExcelJS.Workbook, ws: ExcelJS.Worksheet): ParsedWorkbookResult {
  const warnings: string[] = []
  const projectTitle = cellToText(ws.getRow(1).getCell(4)) || null
  const holidays = parseXlGanttHolidays(wb)

  // 헤더 행(3행)에서 컬럼 위치를 동적으로 확인하되 표준 XLGantt 5.0.0 인덱스를 폴백으로 사용
  const headerRow = ws.getRow(3)
  const findCol = (keywords: string[], fallback: number): number => {
    for (let c = 1; c <= Math.min(40, ws.columnCount || 35); c++) {
      const txt = cellToText(headerRow.getCell(c)).replace(/\s+/g, '').toLowerCase()
      if (keywords.some((k) => txt.includes(k))) return c
    }
    return fallback
  }

  const colTaskGroup = 2
  const colWbsLevel = 3
  const colWbsCode = 4
  const colTaskStart = 5
  const colTaskEnd = 14
  const colNote = findCol(['비고', 'note'], 15)
  const colStart = findCol(['시작일'], 16)
  const colEnd = findCol(['완료일', '종료일'], 17)
  const colCalendar = findCol(['calendar'], 18)
  const colWorkload = findCol(['총작업량'], 19)
  const colActualStart = findCol(['실제시작일'], 23)
  const colActualEnd = findCol(['실제완료일'], 24)
  const colWeight = findCol(['가중치'], 27)
  const colAssignee = findCol(['담당'], 28)
  const colDeliverable = findCol(['산출물'], 29)
  const colProgress = findCol(['실적'], 31)

  const rows: ParsedWbsRow[] = []
  const levelStack: { level: number; tempId: string }[] = []

  for (let r = 5; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const wbsCode = cellToText(row.getCell(colWbsCode))
    const rawLevel = Math.round(cellToNumber(row.getCell(colWbsLevel), 0))

    let title = ''
    let detectedLevel = rawLevel
    for (let c = colTaskStart; c <= colTaskEnd; c++) {
      const t = cellToText(row.getCell(c))
      if (t) {
        title = t
        if (!detectedLevel) detectedLevel = c - colTaskStart + 1
        break
      }
    }

    if (!title && !wbsCode) continue
    if (!title) {
      warnings.push(`${r}행: 작업명이 비어 있어 건너뛰었습니다.`)
      continue
    }

    const level = Math.max(1, detectedLevel || 1)
    while (levelStack.length > 0 && levelStack[levelStack.length - 1].level >= level) {
      levelStack.pop()
    }
    const parentTempId = levelStack.length > 0 ? levelStack[levelStack.length - 1].tempId : null
    const tempId = `row-${r}`
    levelStack.push({ level, tempId })

    const isGroupFlag = cellToText(row.getCell(colTaskGroup)).toUpperCase() === 'G'
    const progressCell = row.getCell(colProgress)
    const progress = normalizeProgress(cellToNumber(progressCell, 0), cellToText(progressCell))
    const weight = cellToNumber(row.getCell(colWeight), 1) || 1
    const totalWorkload = cellToNumber(row.getCell(colWorkload), 0)

    rows.push({
      tempId,
      parentTempId,
      sortOrder: rows.length,
      wbsCode: wbsCode || `${rows.length + 1}`,
      wbsLevel: level,
      isSummary: isGroupFlag,
      title,
      note: cellToText(row.getCell(colNote)) || null,
      assigneeName: cellToText(row.getCell(colAssignee)) || null,
      deliverable: cellToText(row.getCell(colDeliverable)) || null,
      calendarName: cellToText(row.getCell(colCalendar)) || '표준캘린더',
      startDate: cellToDate(row.getCell(colStart)),
      endDate: cellToDate(row.getCell(colEnd)),
      actualStart: cellToDate(row.getCell(colActualStart)),
      actualEnd: cellToDate(row.getCell(colActualEnd)),
      totalWorkload,
      weight,
      progress,
    })
  }

  // 자식 유무로 isSummary 보정
  const parentIds = new Set(rows.map((x) => x.parentTempId).filter(Boolean))
  for (const item of rows) {
    if (parentIds.has(item.tempId)) item.isSummary = true
  }

  return {
    format: 'XLGANTT',
    projectTitle,
    holidays,
    rows,
    warnings,
  }
}

function parseWbsHubTemplate(wb: ExcelJS.Workbook, ws: ExcelJS.Worksheet): ParsedWorkbookResult {
  const warnings: string[] = []
  const holidays = parseXlGanttHolidays(wb)
  const rows: ParsedWbsRow[] = []
  const codeToTempId = new Map<string, string>()

  for (let r = 4; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const rawCode = cellToText(row.getCell(1))
    const title = cellToText(row.getCell(2))
    if (!title && !rawCode) continue
    if (!title) {
      warnings.push(`${r}행: 작업명이 비어 있어 건너뛰었습니다.`)
      continue
    }

    const wbsCode = rawCode || `${rows.length + 1}`
    const parts = wbsCode.split('.').map((p) => p.trim()).filter(Boolean)
    const wbsLevel = Math.max(1, parts.length)
    const parentCode = parts.length > 1 ? parts.slice(0, -1).join('.') : null
    const parentTempId = parentCode ? (codeToTempId.get(parentCode) ?? null) : null
    const tempId = `row-${r}`
    codeToTempId.set(wbsCode, tempId)

    const progressCell = row.getCell(8)
    const progress = normalizeProgress(cellToNumber(progressCell, 0), cellToText(progressCell))
    const weight = cellToNumber(row.getCell(11), 1) || 1
    const status = parseStatusLabel(cellToText(row.getCell(5)))

    rows.push({
      tempId,
      parentTempId,
      sortOrder: rows.length,
      wbsCode,
      wbsLevel,
      isSummary: false,
      title,
      assigneeName: cellToText(row.getCell(3)) || null,
      deliverable: cellToText(row.getCell(4)) || null,
      status,
      startDate: cellToDate(row.getCell(6)),
      endDate: cellToDate(row.getCell(7)),
      progress,
      actualStart: cellToDate(row.getCell(9)),
      actualEnd: cellToDate(row.getCell(10)),
      weight,
      note: cellToText(row.getCell(12)) || null,
      calendarName: '표준캘린더',
      totalWorkload: 0,
    })
  }

  const parentIds = new Set(rows.map((x) => x.parentTempId).filter(Boolean))
  for (const item of rows) {
    if (parentIds.has(item.tempId)) item.isSummary = true
  }

  return {
    format: 'WBS_HUB_TEMPLATE',
    projectTitle: cellToText(ws.getRow(1).getCell(1)) || null,
    holidays,
    rows,
    warnings,
  }
}

function parseWbsHubExport(wb: ExcelJS.Workbook, ws: ExcelJS.Worksheet): ParsedWorkbookResult {
  const warnings: string[] = []
  const holidays = parseXlGanttHolidays(wb)
  const rows: ParsedWbsRow[] = []
  const codeToTempId = new Map<string, string>()
  const levelStack: { level: number; tempId: string }[] = []

  for (let r = 4; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const wbsCode = cellToText(row.getCell(3))
    const title = cellToText(row.getCell(4)).trim()
    if (!title && !wbsCode) continue
    if (!title) {
      warnings.push(`${r}행: 작업명이 비어 있어 건너뛰었습니다.`)
      continue
    }

    const rawLevel = Math.round(cellToNumber(row.getCell(2), 0))
    const parts = wbsCode ? wbsCode.split('.').filter(Boolean) : []
    const level = Math.max(1, rawLevel || parts.length || 1)
    const parentCode = parts.length > 1 ? parts.slice(0, -1).join('.') : null

    while (levelStack.length > 0 && levelStack[levelStack.length - 1].level >= level) {
      levelStack.pop()
    }
    const parentTempId =
      (parentCode ? codeToTempId.get(parentCode) : undefined) ??
      (levelStack.length > 0 ? levelStack[levelStack.length - 1].tempId : null)

    const tempId = `row-${r}`
    if (wbsCode) codeToTempId.set(wbsCode, tempId)
    levelStack.push({ level, tempId })

    const progressCell = row.getCell(14)
    const progress = normalizeProgress(cellToNumber(progressCell, 0), cellToText(progressCell))
    const status = parseStatusLabel(cellToText(row.getCell(7)))

    rows.push({
      tempId,
      parentTempId,
      sortOrder: rows.length,
      wbsCode: wbsCode || `${rows.length + 1}`,
      wbsLevel: level,
      isSummary: cellToText(row.getCell(1)).toUpperCase() === 'G',
      title,
      assigneeName: cellToText(row.getCell(5)) || null,
      deliverable: cellToText(row.getCell(6)) || null,
      status,
      startDate: cellToDate(row.getCell(8)),
      endDate: cellToDate(row.getCell(9)),
      progress,
      actualStart: cellToDate(row.getCell(15)),
      actualEnd: cellToDate(row.getCell(16)),
      note: cellToText(row.getCell(19)) || null,
      calendarName: '표준캘린더',
      totalWorkload: 0,
      weight: 1,
    })
  }

  const parentIds = new Set(rows.map((x) => x.parentTempId).filter(Boolean))
  for (const item of rows) {
    if (parentIds.has(item.tempId)) item.isSummary = true
  }

  return {
    format: 'WBS_HUB_EXPORT',
    projectTitle: cellToText(ws.getRow(1).getCell(1)) || null,
    holidays,
    rows,
    warnings,
  }
}

export async function previewWorkbook(buffer: ArrayBuffer | Uint8Array): Promise<WorkbookPreview> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0])

  const detected = detectSheetFormat(wb)
  const detectedXlGantt = detected.format === 'XLGANTT'
  let detectedRowCount = 0
  if (detected.format !== 'GENERIC' && detected.sheet) {
    const startRow = detected.format === 'XLGANTT' ? 5 : 4
    for (let r = startRow; r <= detected.sheet.rowCount; r++) {
      const row = detected.sheet.getRow(r)
      if (cellToText(row.getCell(1)) || cellToText(row.getCell(2)) || cellToText(row.getCell(4))) {
        detectedRowCount += 1
      }
    }
  }

  const sheets = wb.worksheets
    .filter((ws) => ws.state !== 'hidden' && ws.state !== 'veryHidden')
    .map((ws) => {
      const sampleRows: string[][] = []
      const maxR = Math.min(12, ws.rowCount)
      const maxC = Math.min(20, ws.columnCount || 20)
      for (let r = 1; r <= maxR; r++) {
        const rowVals: string[] = []
        for (let c = 1; c <= maxC; c++) {
          rowVals.push(cellToText(ws.getRow(r).getCell(c)))
        }
        sampleRows.push(rowVals)
      }
      return {
        name: ws.name,
        rowCount: ws.rowCount,
        sampleRows,
      }
    })

  return {
    sheets,
    detectedXlGantt,
    detectedFormat: detected.format,
    detectedRowCount,
  }
}

export async function parseWbsWorkbook(
  buffer: ArrayBuffer | Uint8Array,
  mapping?: GenericColumnMapping
): Promise<ParsedWorkbookResult> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0])

  if (!mapping) {
    const detected = detectSheetFormat(wb)
    if (detected.format === 'XLGANTT' && detected.sheet) {
      return parseXlGanttSchedule(wb, detected.sheet)
    }
    if (detected.format === 'WBS_HUB_TEMPLATE' && detected.sheet) {
      return parseWbsHubTemplate(wb, detected.sheet)
    }
    if (detected.format === 'WBS_HUB_EXPORT' && detected.sheet) {
      return parseWbsHubExport(wb, detected.sheet)
    }
  }

  const scheduleSheet = wb.getWorksheet('Schedule')
  const targetSheet =
    (mapping?.sheetName ? wb.getWorksheet(mapping.sheetName) : undefined) ??
    scheduleSheet ??
    wb.worksheets[0]

  if (!targetSheet) {
    throw new Error('읽을 수 있는 엑셀 시트가 없습니다.')
  }

  if (!mapping) {
    if (isXlGanttSchedule(targetSheet)) return parseXlGanttSchedule(wb, targetSheet)
    if (isWbsHubTemplate(targetSheet)) return parseWbsHubTemplate(wb, targetSheet)
    if (isWbsHubExport(targetSheet)) return parseWbsHubExport(wb, targetSheet)
  }

  const headerRowNum = mapping?.headerRow ?? 1
  const titleCol = mapping?.titleCol ?? 2
  const rows: ParsedWbsRow[] = []
  const warnings: string[] = []
  const codeToTempId = new Map<string, string>()

  for (let r = headerRowNum + 1; r <= targetSheet.rowCount; r++) {
    const row = targetSheet.getRow(r)
    const title = cellToText(row.getCell(titleCol))
    if (!title) continue

    const rawCode = mapping?.wbsCodeCol ? cellToText(row.getCell(mapping.wbsCodeCol)) : `${rows.length + 1}`
    const wbsCode = rawCode || `${rows.length + 1}`
    const parts = wbsCode.split('.').filter(Boolean)
    const wbsLevel = Math.max(1, parts.length)
    const parentCode = parts.length > 1 ? parts.slice(0, -1).join('.') : null
    const parentTempId = parentCode ? (codeToTempId.get(parentCode) ?? null) : null
    const tempId = `row-${r}`
    codeToTempId.set(wbsCode, tempId)

    const progressCell = mapping?.progressCol ? row.getCell(mapping.progressCol) : null
    const progress = progressCell
      ? normalizeProgress(cellToNumber(progressCell, 0), cellToText(progressCell))
      : 0

    rows.push({
      tempId,
      parentTempId,
      sortOrder: rows.length,
      wbsCode,
      wbsLevel,
      isSummary: false,
      title,
      note: mapping?.noteCol ? cellToText(row.getCell(mapping.noteCol)) || null : null,
      assigneeName: mapping?.assigneeCol ? cellToText(row.getCell(mapping.assigneeCol)) || null : null,
      deliverable: mapping?.deliverableCol ? cellToText(row.getCell(mapping.deliverableCol)) || null : null,
      calendarName: '표준캘린더',
      startDate: mapping?.startDateCol ? cellToDate(row.getCell(mapping.startDateCol)) : null,
      endDate: mapping?.endDateCol ? cellToDate(row.getCell(mapping.endDateCol)) : null,
      actualStart: mapping?.actualStartCol ? cellToDate(row.getCell(mapping.actualStartCol)) : null,
      actualEnd: mapping?.actualEndCol ? cellToDate(row.getCell(mapping.actualEndCol)) : null,
      totalWorkload: 0,
      weight: 1,
      progress,
    })
  }

  const parentIds = new Set(rows.map((x) => x.parentTempId).filter(Boolean))
  for (const item of rows) {
    if (parentIds.has(item.tempId)) item.isSummary = true
  }

  return {
    format: 'GENERIC',
    projectTitle: targetSheet.name,
    holidays: [],
    rows,
    warnings,
  }
}

export interface ExportTaskItem {
  wbsCode: string
  wbsLevel: number
  isSummary: boolean
  title: string
  note: string | null
  assigneeName: string | null
  deliverable: string | null
  status: TaskStatusValue
  baselineStart: Date | null
  baselineEnd: Date | null
  startDate: Date | null
  endDate: Date | null
  actualStart: Date | null
  actualEnd: Date | null
  totalDays: number
  totalWorkload: number
  weight: number
  plannedProgress: number
  progress: number
  commentCount: number
  referenceCount: number
}

export interface ExportCommentItem {
  wbsCode: string
  taskTitle: string
  authorName: string
  body: string
  isResolved: boolean
  createdAt: Date
}

export interface ExportReferenceItem {
  wbsCode: string
  taskTitle: string
  tag: string
  type: 'LINK' | 'FILE'
  title: string
  target: string
  createdByName: string
  createdAt: Date
}

export async function exportWbsToXlsx(params: {
  projectName: string
  projectCode?: string | null
  tasks: ExportTaskItem[]
  comments: ExportCommentItem[]
  references: ExportReferenceItem[]
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'web-wbs-hub'
  wb.created = new Date()

  // 1. Schedule 시트
  const ws = wb.addWorksheet('Schedule', {
    views: [{ state: 'frozen', xSplit: 4, ySplit: 3 }],
  })

  ws.mergeCells('A1:P1')
  const titleCell = ws.getCell('A1')
  titleCell.value = `${params.projectName}${params.projectCode ? ` (${params.projectCode})` : ''} — WBS 일정표`
  titleCell.font = { bold: true, size: 14, color: { argb: 'FF0F172A' } }
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' }
  ws.getRow(1).height = 28

  ws.getCell('A2').value = `내보내기 시각: ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`
  ws.getCell('A2').font = { size: 9, color: { argb: 'FF64748B' } }

  const headers = [
    '구분',
    '레벨',
    'WBS',
    '작업명',
    '담당',
    '산출물',
    '상태',
    '시작일',
    '완료일',
    '기준선 완료일',
    '지연(일)',
    '기간(일)',
    '계획(%)',
    '실적(%)',
    '실제시작일',
    '실제완료일',
    '코멘트',
    '레퍼런스',
    '비고',
  ]
  const hRow = ws.getRow(3)
  hRow.values = headers
  hRow.height = 24
  hRow.eachCell((cell) => {
    cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
    cell.alignment = { vertical: 'middle', horizontal: 'center' }
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    }
  })

  params.tasks.forEach((t, idx) => {
    const rowIdx = idx + 4
    const indent = '  '.repeat(Math.max(0, t.wbsLevel - 1))
    const delay = computeDelayDays(t.baselineEnd, t.endDate, t.progress, t.status)
    const row = ws.getRow(rowIdx)
    row.values = [
      t.isSummary ? 'G' : '',
      t.wbsLevel,
      t.wbsCode,
      `${indent}${t.title}`,
      t.assigneeName ?? '',
      t.deliverable ?? '',
      t.status,
      toIsoDate(t.startDate) ?? '',
      toIsoDate(t.endDate) ?? '',
      toIsoDate(t.baselineEnd) ?? '',
      delay > 0 ? `+${delay}` : '',
      t.totalDays,
      `${t.plannedProgress}%`,
      `${t.progress}%`,
      toIsoDate(t.actualStart) ?? '',
      toIsoDate(t.actualEnd) ?? '',
      t.commentCount || '',
      t.referenceCount || '',
      t.note ?? '',
    ]

    const bgColor = t.isSummary
      ? t.wbsLevel === 1
        ? 'FFE2E8F0'
        : 'FFF1F5F9'
      : delay > 0
        ? 'FFFEF2F2'
        : 'FFFFFFFF'

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } }
      cell.font = {
        bold: t.isSummary,
        size: 10,
        color: { argb: delay > 0 && colNumber === 11 ? 'FFDC2626' : 'FF0F172A' },
      }
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      }
      if ([1, 2, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].includes(colNumber)) {
        cell.alignment = { vertical: 'middle', horizontal: 'center' }
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left' }
      }
    })
  })

  ws.columns = [
    { width: 6 },
    { width: 6 },
    { width: 12 },
    { width: 42 },
    { width: 18 },
    { width: 20 },
    { width: 13 },
    { width: 12 },
    { width: 12 },
    { width: 13 },
    { width: 10 },
    { width: 9 },
    { width: 10 },
    { width: 10 },
    { width: 12 },
    { width: 12 },
    { width: 9 },
    { width: 10 },
    { width: 28 },
  ]

  // 2. Comments 시트
  const wsComments = wb.addWorksheet('Comments')
  wsComments.addRow(['WBS', '작업명', '작성자', '상태', '작성일시', '내용']).font = { bold: true }
  for (const c of params.comments) {
    wsComments.addRow([
      c.wbsCode,
      c.taskTitle,
      c.authorName,
      c.isResolved ? '해결됨' : '미해결',
      c.createdAt.toISOString().slice(0, 16).replace('T', ' '),
      c.body,
    ])
  }
  wsComments.columns = [
    { width: 12 },
    { width: 32 },
    { width: 15 },
    { width: 10 },
    { width: 18 },
    { width: 55 },
  ]

  // 3. References 시트
  const wsRefs = wb.addWorksheet('References')
  wsRefs.addRow(['WBS', '작업명', '분류', '유형', '제목', '링크/파일명', '등록자', '등록일시']).font = {
    bold: true,
  }
  for (const r of params.references) {
    wsRefs.addRow([
      r.wbsCode,
      r.taskTitle,
      r.tag,
      r.type,
      r.title,
      r.target,
      r.createdByName,
      r.createdAt.toISOString().slice(0, 16).replace('T', ' '),
    ])
  }
  wsRefs.columns = [
    { width: 12 },
    { width: 32 },
    { width: 14 },
    { width: 8 },
    { width: 28 },
    { width: 45 },
    { width: 15 },
    { width: 18 },
  ]

  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}

export async function generateWbsTemplateXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'web-wbs-hub'
  wb.created = new Date()

  const ws = wb.addWorksheet('Schedule', {
    views: [{ state: 'frozen', xSplit: 2, ySplit: 3 }],
  })

  ws.mergeCells('A1:L1')
  const titleCell = ws.getCell('A1')
  titleCell.value = 'WBS Hub 표준 엑셀 양식 — 엑셀에서 작업·일정을 작성한 뒤 웹에 업로드하세요'
  titleCell.font = { bold: true, size: 13, color: { argb: 'FF0F172A' } }
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' }
  ws.getRow(1).height = 26

  ws.mergeCells('A2:L2')
  const guideCell = ws.getCell('A2')
  guideCell.value =
    '※ WBS 번호(1, 1.1, 1.1.1)로 계층이 자동 인식됩니다. 상위 공정의 시작일·완료일·진척률은 업로드 시 하위 작업 기준으로 자동 계산됩니다. (날짜 형식: YYYY-MM-DD)'
  guideCell.font = { size: 9, color: { argb: 'FF475569' } }
  ws.getRow(2).height = 20

  const headers = [
    'WBS*',
    '작업명*',
    '담당자',
    '산출물',
    '상태',
    '시작일*',
    '완료일*',
    '실적(%)',
    '실제시작일',
    '실제완료일',
    '가중치',
    '비고',
  ]
  const hRow = ws.getRow(3)
  hRow.values = headers
  hRow.height = 24
  hRow.eachCell((cell) => {
    cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } }
    cell.alignment = { vertical: 'middle', horizontal: 'center' }
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    }
  })

  const sampleRows: (string | number)[][] = [
    ['1', '사업관리 및 착수', '', '', '진행중', '2026-12-01', '2026-12-11', 50, '', '', 1, '상위 그룹(자동 합산)'],
    ['1.1', '착수보고회 및 착수계 제출', '김피엠', '착수보고서', '완료', '2026-12-01', '2026-12-04', 100, '2026-12-01', '2026-12-04', 1, ''],
    ['1.2', '사업수행계획서 수립', '김피엠', '사업수행계획서', '진행중', '2026-12-07', '2026-12-11', 30, '2026-12-07', '', 1, ''],
    ['2', '현황 실사 및 설계', '', '', '대기', '2026-12-14', '2026-12-24', 0, '', '', 1, '상위 그룹(자동 합산)'],
    ['2.1', '현장 조사', '', '', '대기', '2026-12-14', '2026-12-18', 0, '', '', 1, ''],
    ['2.1.1', '본원 현장 실사', '이담당', '실사보고서', '대기', '2026-12-14', '2026-12-16', 0, '', '', 1, ''],
    ['2.1.2', '분원 현장 실사', '박담당', '실사보고서', '대기', '2026-12-17', '2026-12-18', 0, '', '', 1, ''],
    ['2.2', '네트워크·시스템 상세 설계', '최설계', '상세설계서', '대기', '2026-12-21', '2026-12-24', 0, '', '', 1, ''],
  ]

  sampleRows.forEach((vals, idx) => {
    const r = idx + 4
    const level = String(vals[0]).split('.').length
    const isGroup = vals[2] === '' && vals[3] === ''
    const row = ws.getRow(r)
    row.values = vals
    row.height = 20

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: isGroup ? (level === 1 ? 'FFE2E8F0' : 'FFF1F5F9') : 'FFFFFFFF' },
      }
      cell.font = { bold: isGroup, size: 10, color: { argb: 'FF0F172A' } }
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      }
      if ([1, 5, 6, 7, 8, 9, 10, 11].includes(colNumber)) {
        cell.alignment = { vertical: 'middle', horizontal: 'center' }
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left', indent: colNumber === 2 ? Math.max(0, level - 1) : 0 }
      }
    })
  })

  // 상태 드롭다운 유효성 검사 (4행~200행)
  for (let r = 4; r <= 200; r++) {
    ws.getCell(r, 5).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"대기,진행중,완료,지연,보류"'],
    }
  }

  ws.columns = [
    { width: 12 },
    { width: 38 },
    { width: 18 },
    { width: 20 },
    { width: 12 },
    { width: 13 },
    { width: 13 },
    { width: 10 },
    { width: 13 },
    { width: 13 },
    { width: 9 },
    { width: 28 },
  ]

  // Calendar 시트
  const wsCal = wb.addWorksheet('Calendar')
  wsCal.getCell('A1').value = '프로젝트 휴무일 설정 (선택 — 등록 시 근무일수 계산에서 제외됩니다)'
  wsCal.getCell('A1').font = { bold: true, size: 11 }
  wsCal.getRow(2).values = ['휴무일자 (YYYY-MM-DD)', '휴무일명']
  wsCal.getRow(2).font = { bold: true }
  wsCal.getRow(3).values = ['2026-12-25', '크리스마스']
  wsCal.columns = [{ width: 24 }, { width: 28 }]

  // 사용안내 시트
  const wsGuide = wb.addWorksheet('사용안내')
  wsGuide.addRow(['WBS Hub 엑셀 양식지 사용 안내']).font = { bold: true, size: 13 }
  wsGuide.addRow(['1. Schedule 시트의 4행부터 작업을 입력·수정하세요. (1~3행 제목/헤더는 유지)'])
  wsGuide.addRow(['2. WBS* 번호(예: 1, 1.1, 1.1.1)의 점(.) 개수로 상하위 계층이 자동 연결됩니다.'])
  wsGuide.addRow(['3. 날짜는 YYYY-MM-DD 형식(예: 2026-12-15)으로 입력하세요.'])
  wsGuide.addRow(['4. 실적(%)은 0~100 숫자(예: 50) 또는 백분율(50%) 모두 인식됩니다.'])
  wsGuide.addRow(['5. 작성한 파일을 웹의 [새 프로젝트 만들기] 또는 프로젝트 내 [엑셀 가져오기]에 업로드하면 바로 반영됩니다.'])
  wsGuide.getColumn(1).width = 90

  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}
