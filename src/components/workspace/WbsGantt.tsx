'use client'

import { useMemo, useState } from 'react'
import { CalendarDays } from 'lucide-react'
import type { HolidayItem, WbsTaskDto } from '@/types/wbs'

interface WbsGanttProps {
  tasks: WbsTaskDto[]
  holidays: HolidayItem[]
  onSelectTask: (taskId: string) => void
}

function toDayIndex(iso: string, minDateMs: number): number {
  const t = new Date(iso.slice(0, 10)).getTime()
  return Math.round((t - minDateMs) / 86400000)
}

export function WbsGantt({ tasks, holidays, onSelectTask }: WbsGanttProps) {
  const [zoom, setZoom] = useState<'week' | 'day'>('week')
  const dayWidth = zoom === 'day' ? 28 : 14

  const { minDate, days } = useMemo(() => {
    const timestamps: number[] = []
    for (const t of tasks) {
      if (t.startDate) timestamps.push(new Date(t.startDate.slice(0, 10)).getTime())
      if (t.endDate) timestamps.push(new Date(t.endDate.slice(0, 10)).getTime())
      if (t.baselineStart) timestamps.push(new Date(t.baselineStart.slice(0, 10)).getTime())
      if (t.baselineEnd) timestamps.push(new Date(t.baselineEnd.slice(0, 10)).getTime())
    }
    const now = new Date()
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    if (timestamps.length === 0) {
      timestamps.push(todayUtc - 7 * 86400000, todayUtc + 30 * 86400000)
    }
    const minMs = Math.min(...timestamps) - 3 * 86400000
    const maxMs = Math.max(...timestamps) + 7 * 86400000
    const totalDays = Math.min(365, Math.max(21, Math.round((maxMs - minMs) / 86400000) + 1))

    const holidaySet = new Set(holidays.map((h) => h.date))
    const list: { iso: string; label: string; isWeekend: boolean; isHoliday: boolean; isMonday: boolean }[] = []
    for (let i = 0; i < totalDays; i++) {
      const d = new Date(minMs + i * 86400000)
      const iso = d.toISOString().slice(0, 10)
      const dow = d.getUTCDay()
      list.push({
        iso,
        label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`,
        isWeekend: dow === 0 || dow === 6,
        isHoliday: holidaySet.has(iso),
        isMonday: dow === 1,
      })
    }
    return { minDate: minMs, days: list }
  }, [tasks, holidays])

  const todayIso = new Date().toISOString().slice(0, 10)
  const todayIdx = days.findIndex((d) => d.iso === todayIso)
  const timelineWidth = days.length * dayWidth

  return (
    <div className="flex flex-col h-full bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-200 bg-slate-50/80 text-xs">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700">
            <CalendarDays className="h-4 w-4 text-emerald-600" />
            분할 간트 타임라인
          </span>
          <div className="flex items-center gap-3 text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-3 h-2 rounded-xs border border-dashed border-slate-400 bg-slate-200/60" />
              기준선(Baseline)
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-3 h-2 rounded-xs bg-sky-500" />
              현재 계획 / 실적
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-3 h-2 rounded-xs bg-red-500" />
              지연
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white p-0.5">
          <button
            type="button"
            onClick={() => setZoom('week')}
            className={`rounded px-2.5 py-1 text-[11px] font-semibold ${
              zoom === 'week' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            주간 보기
          </button>
          <button
            type="button"
            onClick={() => setZoom('day')}
            className={`rounded px-2.5 py-1 text-[11px] font-semibold ${
              zoom === 'day' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            일간 보기
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto flex">
        {/* 좌측 고정 WBS 트리 */}
        <div className="w-80 shrink-0 border-r border-slate-300 bg-white sticky left-0 z-10">
          <div className="h-10 border-b border-slate-300 bg-slate-100 px-3 flex items-center justify-between text-[11px] font-bold text-slate-700">
            <span>WBS / 작업명</span>
            <span>실적</span>
          </div>
          {tasks.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onSelectTask(t.id)}
              className={`w-full h-9 border-b border-slate-100 px-2 flex items-center justify-between gap-2 text-left hover:bg-emerald-50/70 transition ${
                t.isSummary ? 'bg-slate-50/80 font-semibold' : ''
              }`}
            >
              <div
                className="flex items-center gap-1.5 min-w-0"
                style={{ paddingLeft: `${Math.max(0, t.wbsLevel - 1) * 10}px` }}
              >
                <span className="font-mono text-[10px] text-slate-400 shrink-0">{t.wbsCode}</span>
                <span className="text-xs text-slate-800 truncate">{t.title}</span>
              </div>
              <span className="font-mono text-[11px] text-slate-600 tabular-nums shrink-0">
                {t.progress}%
              </span>
            </button>
          ))}
        </div>

        {/* 우측 타임라인 */}
        <div className="relative" style={{ width: timelineWidth }}>
          {/* 날짜 헤더 */}
          <div className="h-10 border-b border-slate-300 bg-slate-100 flex sticky top-0 z-10">
            {days.map((d) => (
              <div
                key={d.iso}
                style={{ width: dayWidth }}
                className={`shrink-0 border-r border-slate-200/70 flex items-center justify-center text-[10px] font-mono ${
                  d.isHoliday
                    ? 'bg-rose-100 text-rose-700 font-bold'
                    : d.isWeekend
                      ? 'bg-slate-200/60 text-slate-400'
                      : 'text-slate-600'
                }`}
                title={d.iso}
              >
                {zoom === 'day' || d.isMonday ? d.label : ''}
              </div>
            ))}
          </div>

          {/* 배경 그리드 + 오늘 표시선 */}
          <div className="relative">
            <div className="absolute inset-0 flex pointer-events-none">
              {days.map((d) => (
                <div
                  key={d.iso}
                  style={{ width: dayWidth }}
                  className={`h-full shrink-0 border-r border-slate-100 ${
                    d.isHoliday ? 'bg-rose-50/70' : d.isWeekend ? 'bg-slate-50/80' : ''
                  }`}
                />
              ))}
            </div>
            {todayIdx >= 0 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-emerald-500 z-10 pointer-events-none"
                style={{ left: todayIdx * dayWidth + dayWidth / 2 }}
                title={`오늘 (${todayIso})`}
              />
            )}

            {tasks.map((t) => {
              const hasDates = Boolean(t.startDate && t.endDate)
              const startIdx = hasDates ? toDayIndex(t.startDate!, minDate) : 0
              const endIdx = hasDates ? toDayIndex(t.endDate!, minDate) : 0
              const barLeft = startIdx * dayWidth
              const barWidth = Math.max(dayWidth, (endIdx - startIdx + 1) * dayWidth)

              const hasBaseline = Boolean(t.baselineStart && t.baselineEnd)
              const bStartIdx = hasBaseline ? toDayIndex(t.baselineStart!, minDate) : 0
              const bEndIdx = hasBaseline ? toDayIndex(t.baselineEnd!, minDate) : 0
              const bLeft = bStartIdx * dayWidth
              const bWidth = Math.max(dayWidth, (bEndIdx - bStartIdx + 1) * dayWidth)

              const isDelayed = t.status === 'DELAYED' || (hasBaseline && endIdx > bEndIdx)

              return (
                <div
                  key={t.id}
                  onClick={() => onSelectTask(t.id)}
                  className="h-9 border-b border-slate-100 relative cursor-pointer hover:bg-emerald-50/30"
                >
                  {hasBaseline && (
                    <div
                      className="absolute top-1.5 h-2 rounded-xs border border-dashed border-slate-400 bg-slate-200/60"
                      style={{ left: bLeft, width: bWidth }}
                      title={`기준선: ${t.baselineStart?.slice(0, 10)} ~ ${t.baselineEnd?.slice(0, 10)}`}
                    />
                  )}
                  {hasDates && (
                    <div
                      className={`absolute bottom-1.5 rounded-sm overflow-hidden shadow-2xs ${
                        t.isSummary
                          ? 'h-3 bg-slate-700'
                          : isDelayed
                            ? 'h-4 bg-red-200 border border-red-400'
                            : 'h-4 bg-sky-100 border border-sky-400'
                      }`}
                      style={{ left: barLeft, width: barWidth }}
                      title={`${t.title} (${t.startDate?.slice(0, 10)} ~ ${t.endDate?.slice(0, 10)}, ${t.progress}%)`}
                    >
                      <div
                        className={`h-full ${
                          t.isSummary
                            ? 'bg-emerald-500'
                            : isDelayed
                              ? 'bg-red-500'
                              : t.progress >= 100
                                ? 'bg-emerald-500'
                                : 'bg-sky-500'
                        }`}
                        style={{ width: `${Math.min(100, t.progress)}%` }}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
