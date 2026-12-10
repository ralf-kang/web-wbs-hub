'use client'

import { useState } from 'react'
import {
  CheckCircle2,
  ExternalLink,
  FileText,
  History,
  Link2,
  MessageSquare,
  Paperclip,
  Reply,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import type {
  AuditLogDto,
  CommentDto,
  ProjectMemberDto,
  ProjectRole,
  ReferenceDto,
  WbsTaskDto,
} from '@/types/wbs'
import { canComment, canEditWbs } from '@/lib/permissions'

interface TaskDetailDrawerProps {
  projectId: string
  task: WbsTaskDto
  myRole: ProjectRole
  members: ProjectMemberDto[]
  comments: CommentDto[]
  references: ReferenceDto[]
  auditLogs: AuditLogDto[]
  initialTab: 'comments' | 'references' | 'audit'
  onClose: () => void
  onRefresh: () => Promise<void>
}

const REFERENCE_TAGS = ['산출물', 'RFP/과업', '설계서', '회의록', '구성도', '위키/두레이', '기타']

export function TaskDetailDrawer({
  projectId,
  task,
  myRole,
  members,
  comments,
  references,
  auditLogs,
  initialTab,
  onClose,
  onRefresh,
}: TaskDetailDrawerProps) {
  const [tab, setTab] = useState<'comments' | 'references' | 'audit'>(initialTab)
  const [commentBody, setCommentBody] = useState('')
  const [replyToId, setReplyToId] = useState<string | null>(null)
  const [submittingComment, setSubmittingComment] = useState(false)

  const [refMode, setRefMode] = useState<'LINK' | 'FILE'>('LINK')
  const [refTag, setRefTag] = useState('산출물')
  const [refTitle, setRefTitle] = useState('')
  const [refUrl, setRefUrl] = useState('')
  const [refFile, setRefFile] = useState<File | null>(null)
  const [submittingRef, setSubmittingRef] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')

  const taskComments = comments.filter((c) => c.taskId === task.id)
  const rootComments = taskComments.filter((c) => !c.parentCommentId)
  const repliesByParent = new Map<string, CommentDto[]>()
  for (const c of taskComments) {
    if (c.parentCommentId) {
      const list = repliesByParent.get(c.parentCommentId) ?? []
      list.push(c)
      repliesByParent.set(c.parentCommentId, list)
    }
  }

  const taskRefs = references.filter((r) => r.taskId === task.id)
  const taskAudits = auditLogs.filter((a) => a.taskId === task.id)

  const allowComment = canComment(myRole)
  const allowEdit = canEditWbs(myRole)

  async function handleSubmitComment(e: React.FormEvent) {
    e.preventDefault()
    if (!commentBody.trim()) return
    setErrorMsg('')
    setSubmittingComment(true)
    try {
      const res = await fetch(`/api/projects/${projectId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: task.id,
          parentCommentId: replyToId,
          body: commentBody,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '코멘트 등록 실패')
      setCommentBody('')
      setReplyToId(null)
      await onRefresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '오류 발생')
    } finally {
      setSubmittingComment(false)
    }
  }

  async function handleToggleResolved(comment: CommentDto) {
    await fetch(`/api/projects/${projectId}/comments`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commentId: comment.id,
        isResolved: !comment.isResolved,
      }),
    })
    await onRefresh()
  }

  async function handleAddReference(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg('')
    setSubmittingRef(true)
    try {
      if (refMode === 'LINK') {
        const res = await fetch(`/api/projects/${projectId}/references`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: task.id,
            tag: refTag,
            title: refTitle,
            url: refUrl,
          }),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || '링크 등록 실패')
        setRefTitle('')
        setRefUrl('')
      } else {
        if (!refFile) throw new Error('첨부할 파일을 선택해주세요.')
        const fd = new FormData()
        fd.append('taskId', task.id)
        fd.append('tag', refTag)
        if (refTitle.trim()) fd.append('title', refTitle.trim())
        fd.append('file', refFile)
        const res = await fetch(`/api/projects/${projectId}/references`, {
          method: 'POST',
          body: fd,
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || '파일 업로드 실패')
        setRefTitle('')
        setRefFile(null)
      }
      await onRefresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '등록 실패')
    } finally {
      setSubmittingRef(false)
    }
  }

  async function handleDeleteReference(refId: string) {
    await fetch(`/api/projects/${projectId}/references?refId=${encodeURIComponent(refId)}`, {
      method: 'DELETE',
    })
    await onRefresh()
  }

  return (
    <div className="fixed inset-y-0 right-0 z-40 w-full max-w-lg border-l border-slate-200 bg-white shadow-2xl flex flex-col">
      {/* 상단 작업 요약 */}
      <div className="border-b border-slate-200 px-5 py-4 bg-slate-50">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700">
                {task.wbsCode}
              </span>
              {task.isSummary && (
                <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                  요약 공정
                </span>
              )}
              <span className="font-mono text-xs text-slate-500">
                실적 {task.progress}% / 계획 {task.plannedProgress}%
              </span>
            </div>
            <h2 className="text-base font-bold text-slate-900 leading-snug">{task.title}</h2>
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
              <span>담당: <strong>{task.assigneeName || '-'}</strong></span>
              <span>
                일정: <span className="font-mono">{task.startDate?.slice(0, 10) || '-'} ~ {task.endDate?.slice(0, 10) || '-'}</span>
              </span>
              {task.baselineEnd && (
                <span className="text-slate-400">
                  기준선: <span className="font-mono">{task.baselineEnd.slice(0, 10)}</span>
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-3 flex gap-1 border-t border-slate-200 pt-3">
          <button
            type="button"
            onClick={() => setTab('comments')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition ${
              tab === 'comments' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            코멘트 ({taskComments.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('references')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition ${
              tab === 'references' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <Paperclip className="h-3.5 w-3.5" />
            레퍼런스 ({taskRefs.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition ${
              tab === 'audit' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            변경이력 ({taskAudits.length})
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="mx-5 mt-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
          {errorMsg}
        </div>
      )}

      {/* 본문 */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {tab === 'comments' && (
          <>
            {rootComments.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                아직 등록된 코멘트가 없습니다. 일정 협의나 이슈를 바로 남겨보세요.
              </div>
            ) : (
              <div className="space-y-3">
                {rootComments.map((c) => {
                  const replies = repliesByParent.get(c.id) ?? []
                  return (
                    <div
                      key={c.id}
                      className={`rounded-xl border p-3.5 text-xs ${
                        c.isResolved ? 'border-emerald-200 bg-emerald-50/40' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-slate-900">{c.author.name}</span>
                          {c.author.department && (
                            <span className="text-[11px] text-slate-400">{c.author.department}</span>
                          )}
                          <span className="text-[11px] text-slate-400">
                            · {new Date(c.createdAt).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {allowComment && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setReplyToId(c.id)}
                              className="rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 inline-flex items-center gap-0.5"
                            >
                              <Reply className="h-3 w-3" />
                              답글
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleResolved(c)}
                              className={`rounded px-1.5 py-0.5 text-[11px] inline-flex items-center gap-0.5 ${
                                c.isResolved
                                  ? 'bg-emerald-100 text-emerald-800 font-semibold'
                                  : 'text-slate-500 hover:bg-slate-100'
                              }`}
                            >
                              <CheckCircle2 className="h-3 w-3" />
                              {c.isResolved ? '해결됨' : '해결 표시'}
                            </button>
                          </div>
                        )}
                      </div>
                      <p className="text-slate-800 whitespace-pre-wrap leading-relaxed">{c.body}</p>

                      {replies.length > 0 && (
                        <div className="mt-3 pl-3 border-l-2 border-slate-200 space-y-2">
                          {replies.map((r) => (
                            <div key={r.id} className="rounded-lg bg-slate-50 p-2.5">
                              <div className="flex items-center gap-1.5 mb-1">
                                <span className="font-semibold text-slate-800">{r.author.name}</span>
                                <span className="text-[10px] text-slate-400">
                                  {new Date(r.createdAt).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                              <p className="text-slate-700 whitespace-pre-wrap">{r.body}</p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}

        {tab === 'references' && (
          <div className="space-y-4">
            {allowEdit && (
              <form onSubmit={handleAddReference} className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => setRefMode('LINK')}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ${
                        refMode === 'LINK' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200'
                      }`}
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      URL 링크
                    </button>
                    <button
                      type="button"
                      onClick={() => setRefMode('FILE')}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ${
                        refMode === 'FILE' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 border border-slate-200'
                      }`}
                    >
                      <Upload className="h-3.5 w-3.5" />
                      파일 첨부
                    </button>
                  </div>
                  <select
                    value={refTag}
                    onChange={(e) => setRefTag(e.target.value)}
                    className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
                  >
                    {REFERENCE_TAGS.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>

                <input
                  type="text"
                  required={refMode === 'LINK'}
                  value={refTitle}
                  onChange={(e) => setRefTitle(e.target.value)}
                  placeholder={refMode === 'LINK' ? '자료 제목 (예: 본원 무선랜 실사결과 위키) *' : '자료 제목 (미입력 시 파일명 사용)'}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
                />

                {refMode === 'LINK' ? (
                  <input
                    type="text"
                    required
                    value={refUrl}
                    onChange={(e) => setRefUrl(e.target.value)}
                    placeholder="https://... (두레이, 위키, NAS, 이슈 링크)"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-mono"
                  />
                ) : (
                  <input
                    type="file"
                    required
                    onChange={(e) => setRefFile(e.target.files?.[0] ?? null)}
                    className="w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border-0 file:bg-slate-200 file:px-3 file:py-1 file:text-xs file:font-semibold"
                  />
                )}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={submittingRef}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {submittingRef ? '등록 중...' : '레퍼런스 추가'}
                  </button>
                </div>
              </form>
            )}

            {taskRefs.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                연결된 레퍼런스 링크나 첨부파일이 없습니다.
              </div>
            ) : (
              <div className="space-y-2.5">
                {taskRefs.map((r) => (
                  <div key={r.id} className="rounded-xl border border-slate-200 bg-white p-3 text-xs space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 mb-1">
                          <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800">
                            {r.tag}
                          </span>
                          <span className="text-[11px] text-slate-400">
                            {r.createdBy.name} · {r.createdAt.slice(0, 10)}
                          </span>
                        </div>
                        {r.type === 'LINK' && r.url ? (
                          <a
                            href={r.url}
                            target="_blank"
                            rel="noreferrer"
                            className="font-semibold text-slate-900 hover:text-emerald-700 inline-flex items-center gap-1 break-all"
                          >
                            {r.title}
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        ) : (
                          <a
                            href={`/api/uploads/${r.id}`}
                            target="_blank"
                            rel="noreferrer"
                            className="font-semibold text-slate-900 hover:text-emerald-700 inline-flex items-center gap-1 break-all"
                          >
                            <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                            {r.title}
                            {r.fileSize ? (
                              <span className="text-[10px] text-slate-400 font-normal">
                                ({Math.max(1, Math.round(r.fileSize / 1024))} KB)
                              </span>
                            ) : null}
                          </a>
                        )}
                      </div>
                      {allowEdit && (
                        <button
                          type="button"
                          onClick={() => handleDeleteReference(r.id)}
                          className="p-1 text-slate-400 hover:text-red-600"
                          title="삭제"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    {r.type === 'FILE' && r.mimeType?.startsWith('image/') && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={`/api/uploads/${r.id}`}
                        alt={r.title}
                        className="max-h-44 rounded-lg border border-slate-200 object-contain bg-slate-50"
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'audit' && (
          <div className="space-y-2.5">
            {taskAudits.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                아직 기록된 수정 이력이 없습니다.
              </div>
            ) : (
              taskAudits.map((a) => (
                <div key={a.id} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 text-xs">
                  <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                    <span className="font-semibold text-slate-800">{a.actor.name}</span>
                    <span>{new Date(a.createdAt).toLocaleString('ko-KR')}</span>
                  </div>
                  <div className="text-slate-700">
                    <span className="font-semibold">{a.fieldName || a.action}</span>:{' '}
                    {a.oldValue ? (
                      <>
                        <span className="line-through text-slate-400">{a.oldValue}</span> →{' '}
                      </>
                    ) : null}
                    <span className="font-semibold text-emerald-700">{a.newValue || '-'}</span>
                  </div>
                  {a.reason && (
                    <div className="mt-1 rounded bg-amber-50 border border-amber-200 px-2 py-1 text-[11px] text-amber-900">
                      사유: {a.reason}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* 하단 코멘트 입력창 */}
      {tab === 'comments' && allowComment && (
        <form onSubmit={handleSubmitComment} className="border-t border-slate-200 bg-slate-50 p-4 space-y-2">
          {replyToId && (
            <div className="flex items-center justify-between text-[11px] text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded">
              <span>답글 작성 중...</span>
              <button type="button" onClick={() => setReplyToId(null)} className="underline">
                취소
              </button>
            </div>
          )}
          <div className="flex flex-wrap gap-1">
            {members.slice(0, 8).map((m) => (
              <button
                key={m.user.id}
                type="button"
                onClick={() => setCommentBody((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}@${m.user.name} `)}
                className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100"
              >
                @{m.user.name}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <textarea
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              placeholder="일정 조율, 특이사항, 협의 내용을 입력하세요..."
              className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={submittingComment || !commentBody.trim()}
              className="rounded-lg bg-emerald-600 px-3.5 text-white hover:bg-emerald-700 disabled:opacity-50 flex items-center justify-center"
              title="코멘트 등록"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
