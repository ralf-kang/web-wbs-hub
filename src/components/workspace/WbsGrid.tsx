'use client'

import { useMemo, useState } from 'react'
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  MessageSquare,
  Paperclip,
  Plus,
  Trash2,
} from 'lucide-react'
import type { ProjectRole, TaskStatus, WbsTaskDto } from '@/types/wbs'
import { canEditWbs } from '@/lib/permissions'

interface WbsGridProps {
  tasks: WbsTaskDto[]
  myRole: ProjectRole
  selectedTaskId: string | null
  searchQuery: string
  filterMode: 'ALL' | 'DELAYED' | 'UNRESOLVED' | 'THIS_WEEK' | 'MINE'
  myName: string
  onSelectTask: (taskId: string, drawerTab?: 'comments' | 'references' | 'audit') => void
  onUpdateTask: (
    taskId: string,
    patch: Record<string, unknown>,
    expectedVersion: number
  ) => Promise<void>
  onRowAction: (
    taskId: string,
    action: 'INDENT' | 'OUTDENT' | 'MOVE_UP' | 'MOVE_DOWN'
  ) => Promise<void>
  onCreateTask: (parentId: string | null, insertAfterTaskId?: string) => Promise<void>
  onDeleteTask: (taskId: string, title: string) => Promise<void>
}

type EditableField =
  | 'title'
  | 'assigneeName'
  | 'deliverable'
  | 'status'
  | 'startDate'
  | 'endDate'
  | 'actualStart'
  | 'actualEnd'
  | 'progress'
  | 'note'

const STATUS_BADGES: Record<TaskStatus, { label: string; cls: string }> = {
  TODO: { label: '대기', cls: 'bg-slate-100 text-slate-700' },
  IN_PROGRESS: { label: '진행중', cls: 'bg-blue-100 text-blue-700' },
  DONE: { label: '완료', cls: 'bg-emerald-100 text-emerald-700' },
  DELAYED: { label: '지연', cls: 'bg-red-100 text-red-700' },
  HOLD: { label: '보류', cls: 'bg-amber-100 text-amber-800' },
}

function isoDateOnly(val: string | null | undefined): string {
  if (!val) return ''
  return val.slice(0, 10)
}

function computeClientDelay(task: WbsTaskDto): number {
  if (task.baselineEnd && task.endDate) {
    const b = new Date(task.baselineEnd.slice(0, 10)).getTime()
    const c = new Date(task.endDate.slice(0, 10)).getTime()
    const diff = Math.round((c - b) / 86400000)
    if (diff > 0) return diff
  }
  if (task.endDate && task.progress < 100 && task.status !== 'DONE' && task.status !== 'HOLD') {
    const today = new Date()
    const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
    const c = new Date(task.endDate.slice(0, 10)).getTime()
    const overdue = Math.round((todayUtc - c) / 86400000)
    if (overdue > 0) return overdue
  }
  return 0
}

const columnHelper = createColumnHelper<WbsTaskDto>()

export function WbsGrid({
  tasks,
  myRole,
  selectedTaskId,
  searchQuery,
  filterMode,
  myName,
  onSelectTask,
  onUpdateTask,
  onRowAction,
  onCreateTask,
  onDeleteTask,
}: WbsGridProps) {
  const editable = canEditWbs(myRole)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set())
  const [editingCell, setEditingCell] = useState<{ taskId: string; field: EditableField } | null>(null)
  const [draftValue, setDraftValue] = useState<string>('')
  const [reasonDraft, setReasonDraft] = useState<string>('')

  const parentMap = useMemo(() => {
    const m = new Map<string, string | null>()
    for (const t of tasks) m.set(t.id, t.parentId)
    return m
  }, [tasks])

  const visibleTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const now = new Date()
    const weekLater = new Date(now.getTime() + 7 * 86400000)
    const todayStr = now.toISOString().slice(0, 10)
    const weekStr = weekLater.toISOString().slice(0, 10)

    const hasActiveFilter = q.length > 0 || filterMode !== 'ALL'

    const matchSet = new Set<string>()
    if (hasActiveFilter) {
      for (const t of tasks) {
        const qMatch =
          !q ||
          t.title.toLowerCase().includes(q) ||
          t.wbsCode.toLowerCase().includes(q) ||
          (t.assigneeName || '').toLowerCase().includes(q) ||
          (t.deliverable || '').toLowerCase().includes(q)

        let fMatch = true
        if (filterMode === 'DELAYED') fMatch = computeClientDelay(t) > 0
        else if (filterMode === 'UNRESOLVED') fMatch = t.unresolvedCommentCount > 0
        else if (filterMode === 'MINE') fMatch = (t.assigneeName || '').includes(myName)
        else if (filterMode === 'THIS_WEEK') {
          const end = isoDateOnly(t.endDate)
          fMatch = Boolean(end && end >= todayStr && end <= weekStr && t.progress < 100)
        }

        if (qMatch && fMatch) {
          matchSet.add(t.id)
          // 부모 계층도 함께 표시하여 트리 문맥 유지
          let p = t.parentId
          while (p) {
            matchSet.add(p)
            p = parentMap.get(p) ?? null
          }
        }
      }
    }

    return tasks.filter((t) => {
      if (hasActiveFilter && !matchSet.has(t.id)) return false
      if (!hasActiveFilter) {
        let p = t.parentId
        while (p) {
          if (collapsedIds.has(p)) return false
          p = parentMap.get(p) ?? null
        }
      }
      return true
    })
  }, [tasks, searchQuery, filterMode, myName, collapsedIds, parentMap])

  function toggleCollapse(taskId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(taskId)) next.delete(taskId)
      else next.add(taskId)
      return next
    })
  }

  function startEdit(task: WbsTaskDto, field: EditableField) {
    if (!editable) return
    // 상위 요약 행은 일정·진척률을 자동 롤업하므로 제목/담당/산출물/비고만 직접 수정 허용
    if (
      task.isSummary &&
      ['startDate', 'endDate', 'actualStart', 'actualEnd', 'progress', 'status'].includes(field)
    ) {
      return
    }
    let val = ''
    if (field === 'title') val = task.title
    else if (field === 'assigneeName') val = task.assigneeName || ''
    else if (field === 'deliverable') val = task.deliverable || ''
    else if (field === 'note') val = task.note || ''
    else if (field === 'status') val = task.status
    else if (field === 'progress') val = String(task.progress)
    else if (field === 'startDate') val = isoDateOnly(task.startDate)
    else if (field === 'endDate') val = isoDateOnly(task.endDate)
    else if (field === 'actualStart') val = isoDateOnly(task.actualStart)
    else if (field === 'actualEnd') val = isoDateOnly(task.actualEnd)

    setEditingCell({ taskId: task.id, field })
    setDraftValue(val)
    setReasonDraft('')
  }

  async function commitEdit(task: WbsTaskDto, field: EditableField, overrideValue?: string) {
    const val = overrideValue !== undefined ? overrideValue : draftValue
    setEditingCell(null)

    const patch: Record<string, unknown> = {}
    if (field === 'title') {
      if (!val.trim() || val.trim() === task.title) return
      patch.title = val.trim()
    } else if (field === 'assigneeName') {
      if (val.trim() === (task.assigneeName || '')) return
      patch.assigneeName = val.trim() || null
    } else if (field === 'deliverable') {
      if (val.trim() === (task.deliverable || '')) return
      patch.deliverable = val.trim() || null
    } else if (field === 'note') {
      if (val.trim() === (task.note || '')) return
      patch.note = val.trim() || null
    } else if (field === 'status') {
      if (val === task.status) return
      patch.status = val
    } else if (field === 'progress') {
      const num = Number(val)
      if (!Number.isFinite(num)) return
      const clamped = Math.min(100, Math.max(0, num))
      if (clamped === task.progress) return
      patch.progress = clamped
    } else if (field === 'startDate' || field === 'endDate' || field === 'actualStart' || field === 'actualEnd') {
      const prevIso = isoDateOnly(task[field])
      if (val === prevIso) return
      patch[field] = val || null
    }

    if (reasonDraft.trim()) {
      patch.reason = reasonDraft.trim()
    }
    setReasonDraft('')
    await onUpdateTask(task.id, patch, task.version)
  }

  function renderEditableTextCell(
    task: WbsTaskDto,
    field: 'assigneeName' | 'deliverable' | 'note',
    placeholder = ''
  ) {
    const isEditing = editingCell?.taskId === task.id && editingCell.field === field
    const currentVal = task[field] || ''
    if (isEditing) {
      return (
        <input
          autoFocus
          value={draftValue}
          onChange={(e) => setDraftValue(e.target.value)}
          onBlur={() => commitEdit(task, field)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitEdit(task, field)
            if (e.key === 'Escape') setEditingCell(null)
          }}
          className="w-full rounded border border-emerald-500 bg-white px-1.5 py-0.5 text-xs focus:outline-none"
        />
      )
    }
    return (
      <div
        onClick={() => editable && startEdit(task, field)}
        className={`min-h-[24px] flex items-center px-1.5 rounded text-xs truncate ${
          editable ? 'cursor-text hover:bg-emerald-50/70' : ''
        } ${currentVal ? 'text-slate-700' : 'text-slate-300'}`}
        title={currentVal || placeholder}
      >
        {currentVal || (editable ? placeholder : '')}
      </div>
    )
  }

  function renderDateCell(
    task: WbsTaskDto,
    field: 'startDate' | 'endDate' | 'actualStart' | 'actualEnd'
  ) {
    const isEditing = editingCell?.taskId === task.id && editingCell.field === field
    const iso = isoDateOnly(task[field])
    const canEditThis = editable && !task.isSummary

    if (isEditing) {
      return (
        <div className="flex flex-col gap-1">
          <input
            autoFocus
            type="date"
            value={draftValue}
            onChange={(e) => setDraftValue(e.target.value)}
            onBlur={() => commitEdit(task, field)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitEdit(task, field)
              if (e.key === 'Escape') setEditingCell(null)
            }}
            className="w-full rounded border border-emerald-500 bg-white px-1 py-0.5 text-[11px] font-mono focus:outline-none"
          />
          {field === 'endDate' && (
            <input
              type="text"
              value={reasonDraft}
              onChange={(e) => setReasonDraft(e.target.value)}
              onMouseDown={(e) => e.stopPropagation()}
              placeholder="변경사유(선택)"
              className="w-full rounded border border-slate-300 bg-amber-50 px-1 py-0.5 text-[10px]"
            />
          )}
        </div>
      )
    }

    return (
      <div
        onClick={() => canEditThis && startEdit(task, field)}
        className={`min-h-[24px] flex items-center justify-center rounded px-1 font-mono text-[11px] tabular-nums ${
          canEditThis ? 'cursor-pointer hover:bg-emerald-50/70' : 'text-slate-500'
        } ${!iso ? 'text-slate-300' : ''}`}
      >
        {iso || '-'}
      </div>
    )
  }

  const columns = useMemo(
    () => [
      columnHelper.accessor('wbsCode', {
        header: 'WBS',
        size: 86,
        cell: (info) => {
          const t = info.row.original
          return (
            <div className="font-mono text-[11px] font-semibold text-slate-600 tabular-nums px-2">
              {t.wbsCode}
            </div>
          )
        },
      }),
      columnHelper.accessor('title', {
        header: '작업명 (계층)',
        size: 340,
        cell: (info) => {
          const t = info.row.original
          const isEditing = editingCell?.taskId === t.id && editingCell.field === 'title'
          const isCollapsed = collapsedIds.has(t.id)
          const indentPx = Math.max(0, t.wbsLevel - 1) * 18

          return (
            <div className="flex items-center justify-between gap-1 group/title pr-1" style={{ paddingLeft: `${indentPx + 6}px` }}>
              <div className="flex items-center gap-1 min-w-0 flex-1">
                {t.isSummary ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleCollapse(t.id)
                    }}
                    className="p-0.5 rounded hover:bg-slate-200 text-slate-500 shrink-0"
                    title={isCollapsed ? '펼치기' : '접기'}
                  >
                    {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  </button>
                ) : (
                  <span className="w-4 shrink-0 inline-block text-center text-slate-300 text-[10px]">•</span>
                )}

                {isEditing ? (
                  <input
                    autoFocus
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    onBlur={() => commitEdit(t, 'title')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitEdit(t, 'title')
                      if (e.key === 'Escape') setEditingCell(null)
                    }}
                    className="w-full rounded border border-emerald-500 bg-white px-1.5 py-0.5 text-xs font-medium focus:outline-none"
                  />
                ) : (
                  <span
                    onDoubleClick={() => editable && startEdit(t, 'title')}
                    onClick={() => onSelectTask(t.id, 'comments')}
                    className={`truncate text-xs cursor-pointer hover:text-emerald-700 ${
                      t.isSummary
                        ? t.wbsLevel === 1
                          ? 'font-bold text-slate-900'
                          : 'font-semibold text-slate-800'
                        : 'text-slate-700'
                    }`}
                    title={`${t.title} (더블클릭: 이름 수정 / 클릭: 상세 패널)`}
                  >
                    {t.title}
                  </span>
                )}
              </div>

              {editable && !isEditing && (
                <div className="hidden group-hover/title:flex items-center gap-0.5 shrink-0 bg-white/90 rounded border border-slate-200 px-0.5 shadow-2xs">
                  <button
                    type="button"
                    onClick={() => onCreateTask(t.id)}
                    className="p-0.5 hover:bg-emerald-50 text-slate-500 hover:text-emerald-700"
                    title="하위 작업 추가"
                  >
                    <CornerDownRight className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onCreateTask(t.parentId, t.id)}
                    className="p-0.5 hover:bg-emerald-50 text-slate-500 hover:text-emerald-700"
                    title="아래에 행 추가"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRowAction(t.id, 'OUTDENT')}
                    className="p-0.5 hover:bg-slate-100 text-slate-500"
                    title="내어쓰기"
                  >
                    <ArrowLeft className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRowAction(t.id, 'INDENT')}
                    className="p-0.5 hover:bg-slate-100 text-slate-500"
                    title="들여쓰기"
                  >
                    <ArrowRight className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRowAction(t.id, 'MOVE_UP')}
                    className="p-0.5 hover:bg-slate-100 text-slate-500"
                    title="위로"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRowAction(t.id, 'MOVE_DOWN')}
                    className="p-0.5 hover:bg-slate-100 text-slate-500"
                    title="아래로"
                  >
                    <ArrowDown className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteTask(t.id, t.title)}
                    className="p-0.5 hover:bg-red-50 text-slate-400 hover:text-red-600"
                    title="삭제"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>
          )
        },
      }),
      columnHelper.display({
        id: 'collab',
        header: '논의·자료',
        size: 92,
        cell: (info) => {
          const t = info.row.original
          return (
            <div className="flex items-center justify-center gap-1.5">
              <button
                type="button"
                onClick={() => onSelectTask(t.id, 'comments')}
                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] tabular-nums transition ${
                  t.unresolvedCommentCount > 0
                    ? 'bg-amber-100 text-amber-800 font-semibold hover:bg-amber-200'
                    : t.commentCount > 0
                      ? 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      : 'text-slate-300 hover:text-slate-600 hover:bg-slate-100'
                }`}
                title={`코멘트 ${t.commentCount}건 (미해결 ${t.unresolvedCommentCount}건)`}
              >
                <MessageSquare className="h-3 w-3" />
                {t.commentCount > 0 ? t.commentCount : ''}
              </button>
              <button
                type="button"
                onClick={() => onSelectTask(t.id, 'references')}
                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] tabular-nums transition ${
                  t.referenceCount > 0
                    ? 'bg-sky-50 text-sky-700 font-semibold hover:bg-sky-100'
                    : 'text-slate-300 hover:text-slate-600 hover:bg-slate-100'
                }`}
                title={`레퍼런스 ${t.referenceCount}건`}
              >
                <Paperclip className="h-3 w-3" />
                {t.referenceCount > 0 ? t.referenceCount : ''}
              </button>
            </div>
          )
        },
      }),
      columnHelper.accessor('assigneeName', {
        header: '담당자',
        size: 120,
        cell: (info) => renderEditableTextCell(info.row.original, 'assigneeName', '담당 입력'),
      }),
      columnHelper.accessor('status', {
        header: '상태',
        size: 84,
        cell: (info) => {
          const t = info.row.original
          const badge = STATUS_BADGES[t.status]
          const isEditing = editingCell?.taskId === t.id && editingCell.field === 'status'
          if (isEditing && !t.isSummary) {
            return (
              <select
                autoFocus
                value={draftValue}
                onChange={(e) => commitEdit(t, 'status', e.target.value)}
                onBlur={() => setEditingCell(null)}
                className="w-full rounded border border-emerald-500 bg-white px-1 py-0.5 text-[11px]"
              >
                <option value="TODO">대기</option>
                <option value="IN_PROGRESS">진행중</option>
                <option value="DONE">완료</option>
                <option value="DELAYED">지연</option>
                <option value="HOLD">보류</option>
              </select>
            )
          }
          return (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={!editable || t.isSummary}
                onClick={() => startEdit(t, 'status')}
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${badge.cls} ${
                  editable && !t.isSummary ? 'cursor-pointer hover:ring-1 hover:ring-slate-300' : 'cursor-default'
                }`}
              >
                {badge.label}
              </button>
            </div>
          )
        },
      }),
      columnHelper.accessor('startDate', {
        header: '시작일',
        size: 108,
        cell: (info) => renderDateCell(info.row.original, 'startDate'),
      }),
      columnHelper.accessor('endDate', {
        header: '완료일',
        size: 108,
        cell: (info) => renderDateCell(info.row.original, 'endDate'),
      }),
      columnHelper.display({
        id: 'delay',
        header: '지연',
        size: 68,
        cell: (info) => {
          const t = info.row.original
          const delay = computeClientDelay(t)
          if (delay <= 0) {
            return <div className="text-center text-[11px] text-slate-300">-</div>
          }
          return (
            <div className="flex justify-center">
              <span className="rounded bg-red-100 px-1.5 py-0.5 font-mono text-[11px] font-bold text-red-700 tabular-nums">
                +{delay}d
              </span>
            </div>
          )
        },
      }),
      columnHelper.accessor('totalDays', {
        header: '기간',
        size: 58,
        cell: (info) => (
          <div className="text-center font-mono text-[11px] text-slate-600 tabular-nums">
            {info.getValue()}일
          </div>
        ),
      }),
      columnHelper.accessor('plannedProgress', {
        header: '계획%',
        size: 66,
        cell: (info) => (
          <div className="text-right pr-2 font-mono text-[11px] text-slate-500 tabular-nums">
            {info.getValue()}%
          </div>
        ),
      }),
      columnHelper.accessor('progress', {
        header: '실적%',
        size: 86,
        cell: (info) => {
          const t = info.row.original
          const isEditing = editingCell?.taskId === t.id && editingCell.field === 'progress'
          if (isEditing && !t.isSummary) {
            return (
              <input
                autoFocus
                type="number"
                min={0}
                max={100}
                step={5}
                value={draftValue}
                onChange={(e) => setDraftValue(e.target.value)}
                onBlur={() => commitEdit(t, 'progress')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitEdit(t, 'progress')
                  if (e.key === 'Escape') setEditingCell(null)
                }}
                className="w-full rounded border border-emerald-500 bg-white px-1.5 py-0.5 text-right text-xs font-mono"
              />
            )
          }
          return (
            <div
              onClick={() => editable && !t.isSummary && startEdit(t, 'progress')}
              className={`px-1.5 py-0.5 rounded ${
                editable && !t.isSummary ? 'cursor-pointer hover:bg-emerald-50/70' : ''
              }`}
              title={t.isSummary ? '하위 작업 자동 합산' : '클릭하여 진척률 수정'}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-mono tabular-nums">
                <span className={t.progress >= 100 ? 'text-emerald-700 font-bold' : 'text-slate-800 font-semibold'}>
                  {t.progress}%
                </span>
              </div>
              <div className="h-1 w-full rounded-full bg-slate-200 overflow-hidden mt-0.5">
                <div
                  className={`h-full ${t.progress >= 100 ? 'bg-emerald-500' : 'bg-blue-500'}`}
                  style={{ width: `${Math.min(100, t.progress)}%` }}
                />
              </div>
            </div>
          )
        },
      }),
      columnHelper.accessor('deliverable', {
        header: '산출물',
        size: 140,
        cell: (info) => renderEditableTextCell(info.row.original, 'deliverable', '산출물'),
      }),
      columnHelper.accessor('actualStart', {
        header: '실제시작',
        size: 102,
        cell: (info) => renderDateCell(info.row.original, 'actualStart'),
      }),
      columnHelper.accessor('actualEnd', {
        header: '실제완료',
        size: 102,
        cell: (info) => renderDateCell(info.row.original, 'actualEnd'),
      }),
      columnHelper.accessor('note', {
        header: '비고',
        size: 180,
        cell: (info) => renderEditableTextCell(info.row.original, 'note', '비고 메모'),
      }),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collapsedIds, editingCell, draftValue, reasonDraft, editable]
  )

  const table = useReactTable({
    data: visibleTasks,
    columns,
    getCoreRowModel: getCoreRowModel(),
  })

  const allGroupIds = useMemo(
    () => tasks.filter((t) => t.isSummary).map((t) => t.id),
    [tasks]
  )

  return (
    <div className="flex flex-col h-full bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200 bg-slate-50/80 text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsedIds(new Set())}
            className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
          >
            모두 펼치기
          </button>
          <button
            type="button"
            onClick={() => setCollapsedIds(new Set(allGroupIds))}
            className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
          >
            모두 접기
          </button>
          <span className="text-slate-400 ml-1">
            표시 {visibleTasks.length} / 전체 {tasks.length}행
          </span>
        </div>
        <div className="flex items-center gap-2">
          {editable && (
            <button
              type="button"
              onClick={() => onCreateTask(null)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              <Plus className="h-3.5 w-3.5" />
              최상위 작업 추가
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left" style={{ minWidth: '1580px' }}>
          <thead className="sticky top-0 z-10 bg-slate-100 border-b border-slate-300">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => (
                  <th
                    key={header.id}
                    style={{ width: header.getSize() }}
                    className="border-r border-slate-200 px-2 py-2 text-[11px] font-bold text-slate-700 select-none whitespace-nowrap"
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-slate-200">
            {table.getRowModel().rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="py-16 text-center text-sm text-slate-400">
                  조건에 맞는 WBS 작업이 없습니다.
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => {
                const t = row.original
                const isSelected = t.id === selectedTaskId
                const delay = computeClientDelay(t)
                const rowBg = isSelected
                  ? 'bg-emerald-50/90'
                  : t.isSummary
                    ? t.wbsLevel === 1
                      ? 'bg-slate-100/90'
                      : 'bg-slate-50/90'
                    : delay > 0
                      ? 'bg-red-50/35 hover:bg-red-50/60'
                      : 'bg-white hover:bg-slate-50/80'

                return (
                  <tr key={row.id} className={`${rowBg} transition-colors`}>
                    {row.getVisibleCells().map((cell) => (
                      <td
                        key={cell.id}
                        style={{ width: cell.column.getSize() }}
                        className="border-r border-slate-200/80 py-1 align-middle"
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
