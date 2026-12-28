'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Download,
  FileSpreadsheet,
  FolderKanban,
  KeyRound,
  LogOut,
  MessageSquare,
  Paperclip,
  Plus,
  Shield,
  Upload,
  UserRound,
  Users,
} from 'lucide-react'
import type { ProjectCategory, ProjectSummaryDto } from '@/types/wbs'

interface UserInfo {
  id: string
  email: string
  name: string
  department: string | null
  systemRole: 'ADMIN' | 'USER'
  mustChangePassword: boolean
  /** false면 KTL 임직원 로그인 전용 계정(비밀번호 없음) — 비밀번호 변경 UI 숨김 */
  hasPassword: boolean
}

const CATEGORY_LABELS: Record<ProjectCategory, string> = {
  INFRA: '정보화 인프라 구축',
  SI: '정보시스템(SI) 구축',
  ETC: '기타/범용',
}

export function ProjectHubClient({ initialUser }: { initialUser: UserInfo }) {
  const router = useRouter()
  const [user, setUser] = useState(initialUser)
  const [projects, setProjects] = useState<ProjectSummaryDto[]>([])
  const [loading, setLoading] = useState(true)
  const [showCreate, setShowCreate] = useState(false)
  const [showPasswordModal, setShowPasswordModal] = useState(initialUser.mustChangePassword && initialUser.hasPassword)

  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [category, setCategory] = useState<ProjectCategory>('INFRA')
  const [description, setDescription] = useState('')
  const [applyTemplate, setApplyTemplate] = useState(true)
  const [excelFile, setExcelFile] = useState<File | null>(null)
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [pwMsg, setPwMsg] = useState('')

  // 내 정보(이름) — KTL 임직원 계정은 첫 로그인 때 이름이 사번이므로 여기서 고친다(PATCH /api/auth/me).
  const [showProfileModal, setShowProfileModal] = useState(false)
  const [profileName, setProfileName] = useState(initialUser.name)
  const [profileMsg, setProfileMsg] = useState('')

  useEffect(() => {
    let active = true
    fetch('/api/projects')
      .then(async (res) => {
        if (res.ok) {
          const data = await res.json()
          if (active) setProjects(data.projects || [])
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault()
    setCreateError('')
    setCreating(true)
    try {
      let res: Response
      if (excelFile) {
        const fd = new FormData()
        fd.append('name', name)
        fd.append('code', code)
        fd.append('category', category)
        fd.append('description', description)
        fd.append('applyTemplate', applyTemplate ? '1' : '0')
        fd.append('file', excelFile)
        res = await fetch('/api/projects', { method: 'POST', body: fd })
      } else {
        res = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, code, category, description, applyTemplate }),
        })
      }
      const data = await res.json()
      if (!res.ok) {
        setCreateError(data.error || '프로젝트 생성에 실패했습니다.')
        return
      }
      if (data.project?.id) {
        setShowCreate(false)
        setExcelFile(null)
        router.push(`/projects/${data.project.id}`)
      }
    } finally {
      setCreating(false)
    }
  }

  async function handleLogout() {
    await fetch('/api/auth/logout', { method: 'POST' })
    router.push('/login')
    router.refresh()
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault()
    setProfileMsg('')
    const trimmed = profileName.trim()
    if (!trimmed) {
      setProfileMsg('이름을 입력해주세요.')
      return
    }
    const res = await fetch('/api/auth/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmed }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      setProfileMsg(data.error || '저장 실패')
      return
    }
    setUser((u) => ({ ...u, name: data.user?.name ?? trimmed }))
    setShowProfileModal(false)
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault()
    setPwMsg('')
    const res = await fetch('/api/auth/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    })
    const data = await res.json()
    if (!res.ok) {
      setPwMsg(data.error || '변경 실패')
      return
    }
    setShowPasswordModal(false)
    setCurrentPassword('')
    setNewPassword('')
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-6 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-xs">
              <FileSpreadsheet className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-900">WBS Hub</h1>
              <p className="text-xs text-slate-500">엑셀(XLGantt) 기반 프로젝트 일정·논의 허브</p>
            </div>
          </div>

          <div className="flex items-center gap-2 pr-24">
            <a
              href="/api/template"
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 transition"
              title="엑셀에서 작성 후 업로드할 수 있는 표준 WBS 양식지 다운로드"
            >
              <Download className="h-3.5 w-3.5" />
              엑셀 양식 다운로드
            </a>
            <span className="text-xs text-slate-600 hidden sm:inline">
              <strong>{user.name}</strong> ({user.department || user.email})
            </span>
            {user.systemRole === 'ADMIN' && (
              <Link
                href="/admin"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Shield className="h-3.5 w-3.5 text-purple-600" />
                계정 관리
              </Link>
            )}
            <button
              type="button"
              onClick={() => {
                setProfileName(user.name)
                setProfileMsg('')
                setShowProfileModal(true)
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              title="내 정보(이름 수정)"
              aria-label="내 정보(이름 수정)"
            >
              <UserRound className="h-3.5 w-3.5" />
            </button>
            {user.hasPassword && (
              <button
                type="button"
                onClick={() => setShowPasswordModal(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                title="비밀번호 변경"
              >
                <KeyRound className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              title="로그아웃"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-8">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
          <div>
            <h2 className="text-xl font-bold text-slate-900">참여 중인 사업 / 프로젝트</h2>
            <p className="text-sm text-slate-500 mt-0.5">
              각 사업별 WBS 시트를 열고 일정을 즉시 수정하거나, 코멘트·레퍼런스를 붙일 수 있습니다.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-emerald-700 transition"
          >
            <Plus className="h-4 w-4" />
            새 프로젝트 만들기
          </button>
        </div>

        {loading ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-400">
            프로젝트 목록을 불러오는 중...
          </div>
        ) : projects.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
            <FolderKanban className="h-10 w-10 text-slate-300 mx-auto mb-3" />
            <h3 className="text-base font-semibold text-slate-800 mb-1">등록된 프로젝트가 없습니다</h3>
            <p className="text-sm text-slate-500 mb-4">
              새 프로젝트를 만들고 기존 XLGantt(.xlsm / .xlsx) 파일을 업로드하거나 표준 템플릿으로 시작해보세요.
            </p>
            <button
              type="button"
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
            >
              <Plus className="h-4 w-4" />
              첫 프로젝트 생성하기
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {projects.map((p) => (
              <Link
                key={p.id}
                href={`/projects/${p.id}`}
                className="group rounded-2xl border border-slate-200 bg-white p-5 shadow-xs hover:border-emerald-400 hover:shadow-md transition flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                      {CATEGORY_LABELS[p.category]}
                    </span>
                    {p.code && (
                      <span className="font-mono text-[11px] text-slate-400">{p.code}</span>
                    )}
                  </div>
                  <h3 className="text-base font-bold text-slate-900 group-hover:text-emerald-700 transition line-clamp-2">
                    {p.name}
                  </h3>
                  {p.description && (
                    <p className="text-xs text-slate-500 mt-1 line-clamp-2">{p.description}</p>
                  )}

                  <div className="mt-4 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500">전체 실적 진척률</span>
                      <span className="font-bold tabular-nums text-slate-900">
                        {p.progress}%
                        <span className="text-slate-400 font-normal ml-1">(계획 {p.plannedProgress}%)</span>
                      </span>
                    </div>
                    <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden relative">
                      <div
                        className="h-full bg-slate-300 absolute left-0 top-0"
                        style={{ width: `${Math.min(100, p.plannedProgress)}%` }}
                      />
                      <div
                        className="h-full bg-emerald-500 relative z-10 rounded-full transition-all"
                        style={{ width: `${Math.min(100, p.progress)}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="mt-5 pt-3.5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                  <div className="flex items-center gap-3 tabular-nums">
                    <span className="inline-flex items-center gap-1" title="참여자">
                      <Users className="h-3.5 w-3.5" />
                      {p.memberCount}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 ${p.unresolvedComments > 0 ? 'text-amber-600 font-semibold' : ''}`}
                      title="미해결 코멘트"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                      {p.unresolvedComments}
                    </span>
                    <span className="inline-flex items-center gap-1" title="레퍼런스">
                      <Paperclip className="h-3.5 w-3.5" />
                      {p.referenceCount}
                    </span>
                  </div>
                  {p.delayedCount > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700">
                      <AlertTriangle className="h-3 w-3" />
                      지연 {p.delayedCount}건
                    </span>
                  ) : (
                    <span className="text-[11px] tabular-nums text-slate-400">
                      작업 {p.taskCount}건
                    </span>
                  )}
                </div>
              </Link>
            ))}
          </div>
        )}
      </main>

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-bold text-slate-900 mb-4">새 WBS 프로젝트 만들기</h3>
            <form onSubmit={handleCreateProject} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  사업 / 프로젝트명 {!excelFile && '*'}
                </label>
                <input
                  type="text"
                  required={!excelFile}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="예: 통합망 구축 사업 (엑셀 첨부 시 파일명 자동 사용 가능)"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">문서 / 사업코드</label>
                  <input
                    type="text"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="예: KTPM-PM-PP-02"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">사업 유형</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as ProjectCategory)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  >
                    <option value="INFRA">정보화 인프라 구축</option>
                    <option value="SI">정보시스템(SI) 구축</option>
                    <option value="ETC">기타 (빈 WBS)</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">설명</label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="사업 범위, 주요 마일스톤 요약"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 flex items-center gap-1.5">
                    <Upload className="h-3.5 w-3.5 text-emerald-600" />
                    작성된 엑셀 WBS 바로 업로드 (선택)
                  </span>
                  <a href="/api/template" className="text-emerald-700 font-semibold hover:underline">
                    양식지 받기
                  </a>
                </div>
                <input
                  type="file"
                  accept=".xlsx,.xlsm"
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null
                    setExcelFile(f)
                    if (f && !name.trim()) {
                      setName(f.name.replace(/\.(xlsx|xlsm)$/i, ''))
                    }
                  }}
                  className="w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border-0 file:bg-emerald-100 file:px-3 file:py-1 file:text-xs file:font-semibold file:text-emerald-800"
                />
                <p className="text-[11px] text-slate-400">
                  표준 양식(.xlsx), 웹에서 내보낸 파일(.xlsx), XLGantt(.xlsm) 모두 업로드 즉시 반영됩니다.
                </p>
              </div>

              {!excelFile && category !== 'ETC' && (
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={applyTemplate}
                    onChange={(e) => setApplyTemplate(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  표준 WBS 템플릿으로 시작 (생성 후 엑셀 업로드로 덮어쓰기 가능)
                </label>
              )}

              {createError && (
                <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                  {createError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {creating ? '생성 중...' : '프로젝트 생성'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showPasswordModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-base font-bold text-slate-900 mb-1">비밀번호 변경</h3>
            <p className="text-xs text-slate-500 mb-4">
              {user.mustChangePassword
                ? '관리자가 발급한 임시 비밀번호입니다. 새 비밀번호를 설정해주세요.'
                : '새 비밀번호를 입력하세요 (6자 이상).'}
            </p>
            <form onSubmit={handleChangePassword} className="space-y-3">
              {!user.mustChangePassword && (
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="현재 비밀번호"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              )}
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="새 비밀번호 (6자 이상)"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              {pwMsg && <p className="text-xs text-red-600">{pwMsg}</p>}
              <div className="flex justify-end gap-2 pt-2">
                {!user.mustChangePassword && (
                  <button
                    type="button"
                    onClick={() => setShowPasswordModal(false)}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm text-slate-600"
                  >
                    닫기
                  </button>
                )}
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700"
                >
                  변경하기
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showProfileModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-base font-bold text-slate-900 mb-1">내 정보</h3>
            <p className="text-xs text-slate-500 mb-4">화면·코멘트에 표시될 이름을 입력하세요.</p>
            <form onSubmit={handleSaveProfile} className="space-y-3">
              <label htmlFor="profile-name" className="block text-xs font-semibold text-slate-700">이름</label>
              <input
                id="profile-name"
                required
                maxLength={60}
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              {profileMsg && <p className="text-xs text-red-600">{profileMsg}</p>}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowProfileModal(false)}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm text-slate-600"
                >
                  닫기
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700"
                >
                  저장
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
