'use client'

import { useState } from 'react'
import { Copy, Link2, Trash2, UserPlus, Users, X } from 'lucide-react'
import { ROLE_LABELS } from '@/lib/permissions'
import type { InviteDto, ProjectMemberDto, ProjectRole } from '@/types/wbs'

interface ProjectMembersModalProps {
  projectId: string
  members: ProjectMemberDto[]
  invites: InviteDto[]
  myRole: ProjectRole
  onClose: () => void
  onRefresh: () => Promise<void>
}

export function ProjectMembersModal({
  projectId,
  members,
  invites,
  myRole,
  onClose,
  onRefresh,
}: ProjectMembersModalProps) {
  const isOwner = myRole === 'OWNER'
  const [email, setEmail] = useState('')
  const [addRole, setAddRole] = useState<ProjectRole>('EDITOR')

  const [inviteLabel, setInviteLabel] = useState('')
  const [inviteRole, setInviteRole] = useState<ProjectRole>('EDITOR')
  const [inviteDays, setInviteDays] = useState(14)
  const [createdUrl, setCreatedUrl] = useState('')
  const [error, setError] = useState('')

  async function handleAddMember(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const res = await fetch(`/api/projects/${projectId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'ADD_MEMBER', email, role: addRole }),
    })
    const data = await res.json()
    if (!res.ok) {
      setError(data.error || '추가 실패')
      return
    }
    setEmail('')
    await onRefresh()
  }

  async function handleChangeRole(userId: string, role: ProjectRole) {
    await fetch(`/api/projects/${projectId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'UPDATE_ROLE', userId, role }),
    })
    await onRefresh()
  }

  async function handleRemoveMember(userId: string) {
    await fetch(`/api/projects/${projectId}/members?userId=${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    })
    await onRefresh()
  }

  async function handleCreateInvite(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const res = await fetch(`/api/projects/${projectId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'CREATE_INVITE',
        label: inviteLabel || undefined,
        role: inviteRole,
        expiresDays: inviteDays,
      }),
    })
    const data = await res.json()
    if (!res.ok) {
      setError(data.error || '초대 링크 발급 실패')
      return
    }
    const url = `${window.location.origin}/invite/${data.rawToken}`
    setCreatedUrl(url)
    setInviteLabel('')
    await onRefresh()
  }

  async function handleRevokeInvite(inviteId: string) {
    await fetch(`/api/projects/${projectId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'REVOKE_INVITE', inviteId }),
    })
    await onRefresh()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4 py-6">
      <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
          <div className="flex items-center gap-2">
            <Users className="h-5 w-5 text-emerald-600" />
            <h3 className="text-base font-bold text-slate-900">참여자 및 초대 링크 관리</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6 text-xs">
          {error && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-red-700">
              {error}
            </div>
          )}

          {isOwner && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
              <div className="font-bold text-slate-800 flex items-center gap-1.5">
                <Link2 className="h-4 w-4 text-emerald-600" />
                초대 링크 발급 (미가입 참여자·협력사도 링크로 즉시 합류 가능)
              </div>
              <form onSubmit={handleCreateInvite} className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <input
                  type="text"
                  value={inviteLabel}
                  onChange={(e) => setInviteLabel(e.target.value)}
                  placeholder="용도 (예: 인프라 구축팀)"
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5"
                />
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as ProjectRole)}
                  className="rounded-lg border border-slate-300 bg-white px-2 py-1.5"
                >
                  <option value="EDITOR">편집자 (팀원)</option>
                  <option value="COMMENTER">코멘트 (발주·감리)</option>
                  <option value="VIEWER">조회 전용</option>
                  <option value="OWNER">PM / 소유자</option>
                </select>
                <select
                  value={inviteDays}
                  onChange={(e) => setInviteDays(Number(e.target.value))}
                  className="rounded-lg border border-slate-300 bg-white px-2 py-1.5"
                >
                  <option value={7}>7일 유효</option>
                  <option value={14}>14일 유효</option>
                  <option value={30}>30일 유효</option>
                  <option value={90}>90일 유효</option>
                </select>
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-700"
                >
                  초대 링크 생성
                </button>
              </form>

              {createdUrl && (
                <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 flex items-center justify-between gap-2">
                  <code className="font-mono text-[11px] text-emerald-900 truncate">{createdUrl}</code>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard.writeText(createdUrl)}
                    className="inline-flex items-center gap-1 rounded bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white shrink-0"
                  >
                    <Copy className="h-3 w-3" />
                    복사
                  </button>
                </div>
              )}

              {invites.length > 0 && (
                <div className="pt-2 space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-500">활성 초대 링크</div>
                  {invites.map((inv) => (
                    <div key={inv.id} className="flex items-center justify-between bg-white rounded border border-slate-200 px-2.5 py-1.5">
                      <div>
                        <span className="font-semibold text-slate-800">{inv.label || '프로젝트 초대'}</span>
                        <span className="ml-2 text-slate-500">{ROLE_LABELS[inv.role]}</span>
                        <span className="ml-2 text-slate-400">· 사용 {inv.usedCount}회</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRevokeInvite(inv.id)}
                        className="text-red-600 hover:underline text-[11px]"
                      >
                        폐기
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {isOwner && (
            <form onSubmit={handleAddMember} className="flex gap-2">
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="기존 가입자 이메일로 바로 추가..."
                className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5"
              />
              <select
                value={addRole}
                onChange={(e) => setAddRole(e.target.value as ProjectRole)}
                className="rounded-lg border border-slate-300 px-2 py-1.5"
              >
                <option value="EDITOR">편집자</option>
                <option value="COMMENTER">코멘트</option>
                <option value="VIEWER">조회 전용</option>
                <option value="OWNER">PM</option>
              </select>
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800"
              >
                <UserPlus className="h-3.5 w-3.5" />
                추가
              </button>
            </form>
          )}

          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <table className="w-full text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2">이름</th>
                  <th className="px-3 py-2">이메일 / 소속</th>
                  <th className="px-3 py-2">권한</th>
                  {isOwner && <th className="px-3 py-2 text-right">관리</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {members.map((m) => (
                  <tr key={m.id}>
                    <td className="px-3 py-2 font-semibold text-slate-900">{m.user.name}</td>
                    <td className="px-3 py-2 text-slate-500">
                      {m.user.email} {m.user.department ? `(${m.user.department})` : ''}
                    </td>
                    <td className="px-3 py-2">
                      {isOwner ? (
                        <select
                          value={m.role}
                          onChange={(e) => handleChangeRole(m.user.id, e.target.value as ProjectRole)}
                          className="rounded border border-slate-200 px-1.5 py-0.5 text-xs"
                        >
                          <option value="OWNER">PM / 소유자</option>
                          <option value="EDITOR">편집자 (팀원)</option>
                          <option value="COMMENTER">검토/코멘트</option>
                          <option value="VIEWER">조회 전용</option>
                        </select>
                      ) : (
                        <span>{ROLE_LABELS[m.role]}</span>
                      )}
                    </td>
                    {isOwner && (
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => handleRemoveMember(m.user.id)}
                          className="text-slate-400 hover:text-red-600"
                          title="제외"
                        >
                          <Trash2 className="h-3.5 w-3.5 inline" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
