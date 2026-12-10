export interface HolidayItem {
  date: string // YYYY-MM-DD
  name: string
}

export type TaskStatusValue = 'TODO' | 'IN_PROGRESS' | 'DONE' | 'DELAYED' | 'HOLD'

export interface WbsNodeInput {
  id: string
  parentId: string | null
  sortOrder: number
  title: string
  startDate: Date | null
  endDate: Date | null
  baselineStart: Date | null
  baselineEnd: Date | null
  actualStart: Date | null
  actualEnd: Date | null
  totalWorkload: number
  weight: number
  progress: number
  status: TaskStatusValue
}

export interface RecomputedWbsFields {
  id: string
  wbsCode: string
  wbsLevel: number
  isSummary: boolean
  startDate: Date | null
  endDate: Date | null
  baselineStart: Date | null
  baselineEnd: Date | null
  actualStart: Date | null
  actualEnd: Date | null
  totalDays: number
  totalWorkload: number
  plannedProgress: number
  progress: number
  status: TaskStatusValue
}

export function toIsoDate(d: Date | null | undefined): string | null {
  if (!d || Number.isNaN(d.getTime())) return null
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function parseDateInput(val: string | Date | null | undefined): Date | null {
  if (!val) return null
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null
    return new Date(Date.UTC(val.getFullYear(), val.getMonth(), val.getDate()))
  }
  const trimmed = String(val).trim()
  if (!trimmed) return null
  const m = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2]) - 1
    const d = Number(m[3])
    return new Date(Date.UTC(y, mo, d))
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return null
  return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()))
}

export function parseHolidaysJson(raw: string | null | undefined): HolidayItem[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((x) => x && typeof x.date === 'string')
      .map((x) => ({ date: x.date.slice(0, 10), name: String(x.name ?? '휴무일') }))
  } catch {
    return []
  }
}

export function countWorkingDays(
  start: Date | null,
  end: Date | null,
  holidays: HolidayItem[] = []
): number {
  if (!start || !end) return 0
  const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()))
  const e = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()))
  if (e < s) return 0

  const holidaySet = new Set(holidays.map((h) => h.date))
  let count = 0
  const cur = new Date(s)
  while (cur <= e) {
    const day = cur.getUTCDay()
    const iso = toIsoDate(cur)
    if (day !== 0 && day !== 6 && (!iso || !holidaySet.has(iso))) {
      count += 1
    }
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return count
}

export function computePlannedProgress(
  start: Date | null,
  end: Date | null,
  holidays: HolidayItem[] = [],
  refDate: Date = new Date()
): number {
  if (!start || !end) return 0
  const ref = new Date(Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate()))
  const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()))
  const e = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()))

  if (ref < s) return 0
  if (ref >= e) return 100

  const total = countWorkingDays(s, e, holidays)
  if (total <= 0) return 0
  const elapsed = countWorkingDays(s, ref, holidays)
  return Math.min(100, Math.max(0, Math.round((elapsed / total) * 1000) / 10))
}

export function computeDelayDays(
  baselineEnd: Date | null,
  currentEnd: Date | null,
  progress: number,
  status: TaskStatusValue,
  refDate: Date = new Date()
): number {
  if (baselineEnd && currentEnd) {
    const diffMs = currentEnd.getTime() - baselineEnd.getTime()
    const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24))
    if (diffDays > 0) return diffDays
  }
  if (currentEnd && progress < 100 && status !== 'DONE' && status !== 'HOLD') {
    const ref = new Date(Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate()))
    const e = new Date(Date.UTC(currentEnd.getUTCFullYear(), currentEnd.getUTCMonth(), currentEnd.getUTCDate()))
    const overdue = Math.round((ref.getTime() - e.getTime()) / (1000 * 60 * 60 * 24))
    if (overdue > 0) return overdue
  }
  return 0
}

function minDate(dates: (Date | null)[]): Date | null {
  const valid = dates.filter((d): d is Date => d !== null)
  if (valid.length === 0) return null
  return new Date(Math.min(...valid.map((d) => d.getTime())))
}

function maxDate(dates: (Date | null)[]): Date | null {
  const valid = dates.filter((d): d is Date => d !== null)
  if (valid.length === 0) return null
  return new Date(Math.max(...valid.map((d) => d.getTime())))
}

export function recomputeWbsTree(
  nodes: WbsNodeInput[],
  holidays: HolidayItem[] = [],
  refDate: Date = new Date()
): Map<string, RecomputedWbsFields> {
  const byId = new Map<string, WbsNodeInput>()
  const childrenMap = new Map<string | null, WbsNodeInput[]>()

  const sorted = [...nodes].sort((a, b) => a.sortOrder - b.sortOrder)
  for (const node of sorted) {
    byId.set(node.id, node)
  }

  for (const node of sorted) {
    const validParentId = node.parentId && byId.has(node.parentId) ? node.parentId : null
    const list = childrenMap.get(validParentId) ?? []
    list.push(node)
    childrenMap.set(validParentId, list)
  }

  const results = new Map<string, RecomputedWbsFields>()

  function traverse(
    parentId: string | null,
    prefix: string,
    level: number,
    visited: Set<string>
  ): RecomputedWbsFields[] {
    const children = childrenMap.get(parentId) ?? []
    const computedChildren: RecomputedWbsFields[] = []

    children.forEach((child, idx) => {
      if (visited.has(child.id)) return
      visited.add(child.id)

      const wbsCode = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`
      const subResults = traverse(child.id, wbsCode, level + 1, visited)
      const isSummary = subResults.length > 0

      if (!isSummary) {
        const totalDays = countWorkingDays(child.startDate, child.endDate, holidays)
        const plannedProgress = computePlannedProgress(child.startDate, child.endDate, holidays, refDate)
        const clampedProgress = Math.min(100, Math.max(0, Math.round(child.progress * 10) / 10))
        let derivedStatus = child.status
        if (clampedProgress >= 100) {
          derivedStatus = 'DONE'
        } else if (
          derivedStatus !== 'HOLD' &&
          computeDelayDays(child.baselineEnd, child.endDate, clampedProgress, derivedStatus, refDate) > 0
        ) {
          derivedStatus = 'DELAYED'
        } else if (clampedProgress > 0 && derivedStatus === 'TODO') {
          derivedStatus = 'IN_PROGRESS'
        }

        const item: RecomputedWbsFields = {
          id: child.id,
          wbsCode,
          wbsLevel: level,
          isSummary: false,
          startDate: child.startDate,
          endDate: child.endDate,
          baselineStart: child.baselineStart,
          baselineEnd: child.baselineEnd,
          actualStart: child.actualStart,
          actualEnd: child.actualEnd,
          totalDays,
          totalWorkload: child.totalWorkload,
          plannedProgress,
          progress: clampedProgress,
          status: derivedStatus,
        }
        results.set(child.id, item)
        computedChildren.push(item)
      } else {
        const startDate = minDate(subResults.map((c) => c.startDate))
        const endDate = maxDate(subResults.map((c) => c.endDate))
        const baselineStart = minDate(subResults.map((c) => c.baselineStart))
        const baselineEnd = maxDate(subResults.map((c) => c.baselineEnd))
        const actualStart = minDate(subResults.map((c) => c.actualStart))
        const allDone = subResults.every((c) => c.progress >= 100)
        const actualEnd = allDone ? maxDate(subResults.map((c) => c.actualEnd)) : null
        const totalDays = countWorkingDays(startDate, endDate, holidays)
        const totalWorkload = Math.round(subResults.reduce((sum, c) => sum + c.totalWorkload, 0) * 10) / 10

        const useWorkload = subResults.every((c) => c.totalWorkload > 0)
        let weightSum = 0
        let plannedWeighted = 0
        let progressWeighted = 0

        for (const c of subResults) {
          const orig = byId.get(c.id)
          const factor = useWorkload
            ? c.totalWorkload
            : Math.max(orig?.weight ?? 1, 0.1) * Math.max(c.totalDays, 1)
          weightSum += factor
          plannedWeighted += c.plannedProgress * factor
          progressWeighted += c.progress * factor
        }

        const plannedProgress = weightSum > 0 ? Math.round((plannedWeighted / weightSum) * 10) / 10 : 0
        const progress = weightSum > 0 ? Math.round((progressWeighted / weightSum) * 10) / 10 : 0

        let status: TaskStatusValue = 'TODO'
        if (allDone) {
          status = 'DONE'
        } else if (subResults.some((c) => c.status === 'DELAYED')) {
          status = 'DELAYED'
        } else if (progress > 0 || subResults.some((c) => c.status === 'IN_PROGRESS')) {
          status = 'IN_PROGRESS'
        } else if (subResults.every((c) => c.status === 'HOLD')) {
          status = 'HOLD'
        }

        const item: RecomputedWbsFields = {
          id: child.id,
          wbsCode,
          wbsLevel: level,
          isSummary: true,
          startDate,
          endDate,
          baselineStart,
          baselineEnd,
          actualStart,
          actualEnd,
          totalDays,
          totalWorkload,
          plannedProgress,
          progress,
          status,
        }
        results.set(child.id, item)
        computedChildren.push(item)
      }
    })

    return computedChildren
  }

  traverse(null, '', 1, new Set<string>())
  return results
}
