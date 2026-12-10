'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CalendarRange,
  Download,
  FileSpreadsheet,
  Flag,
  FolderOpen,
  MessageSquare,
  Paperclip,
  Search,
  Upload,
  Users,
} from 'lucide-react'
import type { HolidayItem, ProjectWorkspacePayload } from '@/types/wbs'
import { canEditWbs, canManageProject, ROLE_LABELS } from '@/lib/permissions'
import { WbsGrid } from './WbsGrid'
import { WbsGantt } from './WbsGantt'
import { TaskDetailDrawer } from './TaskDetailDrawer'
import { ExcelImportModal } from './ExcelImportModal'
import { ProjectMembersModal } from './ProjectMembersModal'
import { ActivityFeedView, ReferencesHubView } from './ActivityAndRefsViews'

interface ProjectWorkspaceClientProps {
  projectId: string
  currentUser: {
    id: string
    name: string
    email: string
  }
}

export function ProjectWorkspaceClient({
  projectId,
  currentUser,
}: ProjectWorkspaceClientProps) {
  const [data, setData] = useState<ProjectWorkspacePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [liveToast, setLiveToast] = useState<string | null>(null)
  const [sseConnected, setSseConnected] = useState(false)

  const [viewTab, setViewTab] = useState<'sheet' | 'gantt' | 'activity' | 'references'>('sheet')
  const [searchQuery, setSearchQuery] = useState('')
  const [filterMode, setFilterMode] = useState<'ALL' | 'DELAYED' | 'UNRESOLVED' | 'THIS_WEEK' | 'MINE'>('ALL')

  const [drawerState, setDrawerState] = useState<{
    taskId: string
    tab: 'comments' | 'references' | 'audit'
  } | null>(null)

  const [showImport, setShowImport] = useState(false)
  const [showMembers, setShowMembers] = useState(false)

  const loadWorkspace = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}`, { cache: 'no-store' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || '프로젝트를 불러올 수 없습니다.')
      setData(json)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : '오류가 발생했습니다.')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    let active = true
    fetch(`/api/projects/${projectId}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json()
        if (!res.ok) throw new Error(json.error || '프로젝트를 불러올 수 없습니다.')
        if (active) {
          setData(json)
          setError('')
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : '오류가 발생했습니다.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [projectId])

  // 실시간 SSE 동기화
  useEffect(() => {
    const es = new EventSource(`/api/projects/${projectId}/events`)
    es.addEventListener('connected', () => setSseConnected(true))
    es.addEventListener('update', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data)
        if (parsed.actorId !== currentUser.id && parsed.summary) {
          setLiveToast(`${parsed.actorName}: ${parsed.summary}`)
          setTimeout(() => setLiveToast(null), 4000)
        }
        loadWorkspace()
      } catch {
        loadWorkspace()
      }
    })
    es.onerror = () => setSseConnected(false)
    return () => {
      es.close()
    }
  }, [projectId, currentUser.id, loadWorkspace])

  const holidays = useMemo<HolidayItem[]>(() => {
    const raw = data?.project.holidaysJson
    if (!raw) return []
    try {
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? arr : []
    } catch {
      return []
    }
  }, [data])

  const kpis = useMemo(() => {
    if (!data) return null
    const roots = data.tasks.filter((t) => t.wbsLevel === 1)
    const leaves = data.tasks.filter((t) => !t.isSummary)
    const progress =
      roots.length > 0
        ? Math.round((roots.reduce((s, r) => s + r.progress, 0) / roots.length) * 10) / 10
        : 0
    const planned =
      roots.length > 0
        ? Math.round((roots.reduce((s, r) => s + r.plannedProgress, 0) / roots.length) * 10) / 10
        : 0
    const delayed = leaves.filter((t) => t.status === 'DELAYED').length
    const unresolved = data.comments.filter((c) => !c.isResolved).length
    return {
      progress,
      planned,
      leafCount: leaves.length,
      delayed,
      unresolved,
      refCount: data.references.length,
    }
  }, [data])

  async function handleUpdateTask(
    taskId: string,
    patch: Record<string, unknown>,
    expectedVersion: number
  ) {
    const res = await fetch(`/api/projects/${projectId}/tasks/${taskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...patch, expectedVersion }),
    })
    if (res.status === 409) {
      const d = await res.json()
      alert(d.error || '충돌이 발생해 최신 데이터를 다시 불러옵니다.')
    }
    await loadWorkspace()
  }

  async function handleRowAction(
    taskId: string,
    action: 'INDENT' | 'OUTDENT' | 'MOVE_UP' | 'MOVE_DOWN'
  ) {
    await fetch(`/api/projects/${projectId}/tasks/${taskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    })
    await loadWorkspace()
  }

  async function handleCreateTask(parentId: string | null, insertAfterTaskId?: string) {
    const title = window.prompt('새 작업명을 입력하세요:', '새 단위 작업')
    if (!title || !title.trim()) return
    await fetch(`/api/projects/${projectId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId, insertAfterTaskId, title: title.trim() }),
    })
    await loadWorkspace()
  }

  async function handleDeleteTask(taskId: string, title: string) {
    if (!window.confirm(`'${title}' 작업(하위 작업 포함)을 삭제하시겠습니까?`)) return
    await fetch(`/api/projects/${projectId}/tasks/${taskId}`, {
      method: 'DELETE',
    })
    if (drawerState?.taskId === taskId) setDrawerState(null)
    await loadWorkspace()
  }

  async function handleSnapshotBaseline() {
    if (
      !window.confirm(
        '현재 WBS의 시작일·완료일을 기준선(Baseline)으로 저장하시겠습니까? 이후 일정이 변경되면 지연 일수가 자동 계산됩니다.'
      )
    ) {
      return
    }
    await fetch(`/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'SNAPSHOT_BASELINE' }),
    })
    await loadWorkspace()
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        WBS 워크스페이스를 불러오는 중...
      </div>
    )
  }

  if (error || !data) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 text-sm">
        <p className="text-red-600 font-semibold">{error || '오류가 발생했습니다.'}</p>
        <Link href="/" className="rounded-lg bg-slate-900 px-4 py-2 text-white text-xs">
          프로젝트 목록으로
        </Link>
      </div>
    )
  }

  const selectedTask = drawerState
    ? data.tasks.find((t) => t.id === drawerState.taskId) ?? null
    : null

  return (
    <div className="h-screen flex flex-col bg-slate-100 overflow-hidden">
      {/* 상단 헤더 */}
      <header className="bg-white border-b border-slate-200 px-5 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/"
            className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
            title="프로젝트 목록"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-base font-bold text-slate-900 truncate">{data.project.name}</h1>
              {data.project.code && (
                <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                  {data.project.code}
                </span>
              )}
              <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                {ROLE_LABELS[data.myRole]}
              </span>
              <span
                className={`inline-flex items-center gap-1 text-[11px] ${
                  sseConnected ? 'text-emerald-600' : 'text-slate-400'
                }`}
                title="실시간 협업 동기화 상태"
              >
                <span className={`h-1.5 w-1.5 rounded-full ${sseConnected ? 'bg-emerald-500 animate-pulse' : 'bg-slate-300'}`} />
                {sseConnected ? '실시간' : '대기'}
              </span>
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5">
              기간: {data.project.startDate?.slice(0, 10) || '-'} ~ {data.project.endDate?.slice(0, 10) || '-'}
              {data.project.baselineLockedAt && (
                <span className="ml-3">
                  · 기준선 저장: {data.project.baselineLockedAt.slice(0, 10)}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pr-24">
          <a
            href="/api/template"
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
            title="엑셀 작성용 표준 양식지 다운로드"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            양식 다운로드
          </a>
          <a
            href={`/api/projects/${projectId}/export`}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5 text-emerald-600" />
            엑셀 내보내기
          </a>
          {canEditWbs(data.myRole) && (
            <button
              type="button"
              onClick={() => setShowImport(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Upload className="h-3.5 w-3.5 text-blue-600" />
              엑셀 가져오기
            </button>
          )}
          {canManageProject(data.myRole) && (
            <button
              type="button"
              onClick={handleSnapshotBaseline}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Flag className="h-3.5 w-3.5 text-amber-600" />
              기준선 저장
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowMembers(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Users className="h-3.5 w-3.5" />
            참여자 ({data.project.members.length})
          </button>
        </div>
      </header>

      {/* KPI & 뷰 전환 바 */}
      <div className="bg-white border-b border-slate-200 px-5 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-1.5">
          {[
            { id: 'sheet', label: '엑셀 시트', icon: FileSpreadsheet },
            { id: 'gantt', label: '간트 차트', icon: CalendarRange },
            { id: 'activity', label: '변경·논의 피드', icon: Activity },
            { id: 'references', label: '레퍼런스 모음', icon: FolderOpen },
          ].map((item) => {
            const Icon = item.icon
            const active = viewTab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setViewTab(item.id as typeof viewTab)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? 'bg-emerald-600 text-white shadow-2xs'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            )
          })}
        </div>

        {/* 요약 KPI */}
        {kpis && (
          <div className="hidden xl:flex items-center gap-4 text-xs">
            <span>
              실적 <strong className="font-mono text-emerald-700">{kpis.progress}%</strong>
              <span className="text-slate-400 ml-1">(계획 {kpis.planned}%)</span>
            </span>
            <span className={`inline-flex items-center gap-1 ${kpis.delayed > 0 ? 'text-red-600 font-bold' : 'text-slate-500'}`}>
              <AlertTriangle className="h-3.5 w-3.5" />
              지연 {kpis.delayed}
            </span>
            <span className={`inline-flex items-center gap-1 ${kpis.unresolved > 0 ? 'text-amber-600 font-bold' : 'text-slate-500'}`}>
              <MessageSquare className="h-3.5 w-3.5" />
              미해결 {kpis.unresolved}
            </span>
            <span className="inline-flex items-center gap-1 text-slate-500">
              <Paperclip className="h-3.5 w-3.5" />
              레퍼런스 {kpis.refCount}
            </span>
          </div>
        )}

        {/* 검색 & 필터 (시트 뷰) */}
        {viewTab === 'sheet' && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="WBS, 작업명, 담당자 검색"
                className="w-48 rounded-lg border border-slate-300 pl-8 pr-2.5 py-1 text-xs focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-1">
              {[
                { id: 'ALL', label: '전체' },
                { id: 'MINE', label: '내 담당' },
                { id: 'DELAYED', label: '지연' },
                { id: 'UNRESOLVED', label: '미해결 코멘트' },
                { id: 'THIS_WEEK', label: '금주 마감' },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilterMode(f.id as typeof filterMode)}
                  className={`rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                    filterMode === f.id
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 실시간 알림 토스트 */}
      {liveToast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 rounded-full bg-slate-900 text-white px-4 py-2 text-xs font-medium shadow-lg">
          {liveToast}
        </div>
      )}

      {/* 메인 콘텐츠 */}
      <main className="flex-1 min-h-0 p-4">
        {viewTab === 'sheet' && (
          <WbsGrid
            tasks={data.tasks}
            myRole={data.myRole}
            selectedTaskId={drawerState?.taskId ?? null}
            searchQuery={searchQuery}
            filterMode={filterMode}
            myName={currentUser.name}
            onSelectTask={(taskId, tab = 'comments') => setDrawerState({ taskId, tab })}
            onUpdateTask={handleUpdateTask}
            onRowAction={handleRowAction}
            onCreateTask={handleCreateTask}
            onDeleteTask={handleDeleteTask}
          />
        )}

        {viewTab === 'gantt' && (
          <WbsGantt
            tasks={data.tasks}
            holidays={holidays}
            onSelectTask={(taskId) => setDrawerState({ taskId, tab: 'comments' })}
          />
        )}

        {viewTab === 'activity' && (
          <ActivityFeedView
            tasks={data.tasks}
            comments={data.comments}
            auditLogs={data.auditLogs}
            onSelectTask={(taskId, tab) => setDrawerState({ taskId, tab })}
          />
        )}

        {viewTab === 'references' && (
          <ReferencesHubView
            references={data.references}
            onSelectTask={(taskId, tab) => setDrawerState({ taskId, tab })}
          />
        )}
      </main>

      {selectedTask && drawerState && (
        <TaskDetailDrawer
          key={`${selectedTask.id}-${drawerState.tab}`}
          projectId={projectId}
          task={selectedTask}
          myRole={data.myRole}
          members={data.project.members}
          comments={data.comments}
          references={data.references}
          auditLogs={data.auditLogs}
          initialTab={drawerState.tab}
          onClose={() => setDrawerState(null)}
          onRefresh={loadWorkspace}
        />
      )}

      {showImport && (
        <ExcelImportModal
          projectId={projectId}
          onClose={() => setShowImport(false)}
          onImported={loadWorkspace}
        />
      )}

      {showMembers && (
        <ProjectMembersModal
          projectId={projectId}
          members={data.project.members}
          invites={data.project.invites}
          myRole={data.myRole}
          onClose={() => setShowMembers(false)}
          onRefresh={loadWorkspace}
        />
      )}
    </div>
  )
}
