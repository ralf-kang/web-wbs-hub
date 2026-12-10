'use client'

import { useState } from 'react'
import { ExternalLink, FileText, History, MessageSquare, Paperclip } from 'lucide-react'
import type { AuditLogDto, CommentDto, ReferenceDto, WbsTaskDto } from '@/types/wbs'

export function ActivityFeedView({
  tasks,
  comments,
  auditLogs,
  onSelectTask,
}: {
  tasks: WbsTaskDto[]
  comments: CommentDto[]
  auditLogs: AuditLogDto[]
  onSelectTask: (taskId: string, tab: 'comments' | 'audit') => void
}) {
  const [onlyUnresolved, setOnlyUnresolved] = useState(false)
  const taskById = new Map(tasks.map((t) => [t.id, t]))

  const filteredComments = onlyUnresolved ? comments.filter((c) => !c.isResolved) : comments

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 h-full overflow-auto">
      <div className="rounded-xl border border-slate-200 bg-white flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
          <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
            <MessageSquare className="h-4 w-4 text-amber-600" />
            프로젝트 코멘트 모아보기 ({filteredComments.length})
          </span>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
            <input
              type="checkbox"
              checked={onlyUnresolved}
              onChange={(e) => setOnlyUnresolved(e.target.checked)}
            />
            미해결만 보기
          </label>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {filteredComments.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-400">표시할 코멘트가 없습니다.</div>
          ) : (
            [...filteredComments].reverse().map((c) => {
              const t = taskById.get(c.taskId)
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => onSelectTask(c.taskId, 'comments')}
                  className="w-full text-left p-3.5 hover:bg-slate-50 transition block"
                >
                  <div className="flex items-center justify-between text-[11px] mb-1">
                    <span className="font-mono font-semibold text-emerald-700">
                      {t?.wbsCode} {t?.title}
                    </span>
                    <span className={c.isResolved ? 'text-emerald-600' : 'text-amber-600 font-semibold'}>
                      {c.isResolved ? '해결됨' : '미해결'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-800 line-clamp-2">{c.body}</p>
                  <div className="mt-1 text-[10px] text-slate-400">
                    {c.author.name} · {new Date(c.createdAt).toLocaleString('ko-KR')}
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center gap-1.5">
          <History className="h-4 w-4 text-blue-600" />
          <span className="text-xs font-bold text-slate-800">최근 변경 이력 ({auditLogs.length})</span>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {auditLogs.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-400">기록된 변경 이력이 없습니다.</div>
          ) : (
            auditLogs.map((a) => (
              <div
                key={a.id}
                onClick={() => a.taskId && onSelectTask(a.taskId, 'audit')}
                className={`p-3.5 text-xs ${a.taskId ? 'cursor-pointer hover:bg-slate-50' : ''}`}
              >
                <div className="flex items-center justify-between text-[11px] text-slate-500 mb-0.5">
                  <span className="font-semibold text-slate-900">
                    {a.actor.name} · <span className="text-slate-600">{a.taskWbsCode || ''} {a.taskTitle}</span>
                  </span>
                  <span>{new Date(a.createdAt).toLocaleString('ko-KR')}</span>
                </div>
                <div className="text-slate-700">
                  <span className="font-semibold">{a.fieldName || a.action}</span>:{' '}
                  {a.oldValue && <span className="line-through text-slate-400 mr-1">{a.oldValue} →</span>}
                  <span className="font-semibold text-emerald-700">{a.newValue || '-'}</span>
                </div>
                {a.reason && <div className="mt-1 text-[11px] text-amber-800">사유: {a.reason}</div>}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

export function ReferencesHubView({
  references,
  onSelectTask,
}: {
  references: ReferenceDto[]
  onSelectTask: (taskId: string, tab: 'references') => void
}) {
  const [query, setQuery] = useState('')
  const filtered = references.filter((r) => {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return (
      r.title.toLowerCase().includes(q) ||
      r.tag.toLowerCase().includes(q) ||
      r.task.title.toLowerCase().includes(q) ||
      r.task.wbsCode.toLowerCase().includes(q)
    )
  })

  return (
    <div className="rounded-xl border border-slate-200 bg-white flex flex-col h-full overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-4">
        <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
          <Paperclip className="h-4 w-4 text-sky-600" />
          프로젝트 전체 레퍼런스 모음 ({filtered.length})
        </span>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="자료명, 태그, 작업명 검색..."
          className="w-64 rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs"
        />
      </div>
      <div className="flex-1 overflow-auto">
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
            <tr>
              <th className="px-4 py-2.5">관련 WBS 작업</th>
              <th className="px-4 py-2.5">분류</th>
              <th className="px-4 py-2.5">자료명 / 링크</th>
              <th className="px-4 py-2.5">등록자</th>
              <th className="px-4 py-2.5">등록일</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-12 text-center text-slate-400">
                  등록된 레퍼런스가 없습니다.
                </td>
              </tr>
            ) : (
              filtered.map((r) => (
                <tr key={r.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => onSelectTask(r.taskId, 'references')}
                      className="font-mono text-emerald-700 hover:underline text-left"
                    >
                      {r.task.wbsCode} {r.task.title}
                    </button>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-semibold text-sky-800">
                      {r.tag}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">
                    {r.type === 'LINK' && r.url ? (
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noreferrer"
                        className="font-semibold text-slate-900 hover:text-emerald-700 inline-flex items-center gap-1"
                      >
                        {r.title}
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : (
                      <a
                        href={`/api/uploads/${r.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="font-semibold text-slate-900 hover:text-emerald-700 inline-flex items-center gap-1"
                      >
                        <FileText className="h-3.5 w-3.5 text-slate-500" />
                        {r.title}
                      </a>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-slate-600">{r.createdBy.name}</td>
                  <td className="px-4 py-2.5 font-mono text-slate-400">{r.createdAt.slice(0, 10)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
