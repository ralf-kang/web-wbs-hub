'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { CheckCircle2, FileSpreadsheet, ShieldAlert, UserPlus } from 'lucide-react'
import { ROLE_LABELS } from '@/lib/permissions'
import type { ProjectRole } from '@/types/wbs'

interface InviteInfo {
  invite: {
    label: string | null
    role: ProjectRole
    project: { id: string; name: string; code: string | null; category: string } | null
    expiresAt: string | null
  }
  currentUser: { id: string; email: string; name: string } | null
}

export default function InvitePage() {
  const params = useParams<{ token: string }>()
  const router = useRouter()
  const token = params.token

  const [info, setInfo] = useState<InviteInfo | null>(null)
  const [loadError, setLoadError] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [department, setDepartment] = useState('')
  const [password, setPassword] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    fetch(`/api/invites/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || '초대 링크를 확인할 수 없습니다.')
        setInfo(data)
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : '오류가 발생했습니다.')
      })
  }, [token])

  async function handleAccept(e: React.FormEvent) {
    e.preventDefault()
    setSubmitError('')
    setSubmitting(true)
    try {
      const payload = info?.currentUser
        ? {}
        : { name, email, department, password }

      const res = await fetch(`/api/invites/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (!res.ok) {
        setSubmitError(data.error || '초대 수락에 실패했습니다.')
        return
      }
      router.push(data.projectId ? `/projects/${data.projectId}` : '/')
      router.refresh()
    } catch {
      setSubmitError('네트워크 오류가 발생했습니다.')
    } finally {
      setSubmitting(false)
    }
  }

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
        <div className="max-w-md w-full rounded-2xl border border-red-200 bg-white p-8 text-center shadow-sm">
          <ShieldAlert className="h-10 w-10 text-red-500 mx-auto mb-3" />
          <h1 className="text-lg font-bold text-slate-900 mb-2">초대 링크 오류</h1>
          <p className="text-sm text-slate-600 mb-5">{loadError}</p>
          <Link
            href="/login"
            className="inline-block rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
          >
            로그인 페이지로 이동
          </Link>
        </div>
      </div>
    )
  }

  if (!info) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        초대 정보를 확인하는 중...
      </div>
    )
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-100 to-emerald-50 px-4 py-8">
      <div className="max-w-md w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
        <div className="flex items-center gap-3 mb-5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white">
            <FileSpreadsheet className="h-5 w-5" />
          </div>
          <div>
            <p className="text-xs font-semibold text-emerald-700">WBS Hub 프로젝트 초대</p>
            <h1 className="text-lg font-bold text-slate-900">
              {info.invite.project?.name || 'WBS 협업 워크스페이스'}
            </h1>
          </div>
        </div>

        <div className="mb-6 rounded-xl bg-slate-50 border border-slate-200 p-4 text-xs space-y-1.5">
          {info.invite.label && (
            <div className="text-slate-600">
              초대명: <span className="font-semibold text-slate-900">{info.invite.label}</span>
            </div>
          )}
          <div className="text-slate-600">
            부여 권한:{' '}
            <span className="inline-flex items-center rounded-md bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800">
              {ROLE_LABELS[info.invite.role]}
            </span>
          </div>
        </div>

        <form onSubmit={handleAccept} className="space-y-4">
          {info.currentUser ? (
            <div className="rounded-lg bg-blue-50 border border-blue-200 p-3 text-xs text-blue-900 flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 text-blue-600 shrink-0 mt-0.5" />
              <div>
                현재 <strong>{info.currentUser.name}</strong> ({info.currentUser.email}) 계정으로 로그인되어 있습니다. 아래 버튼을 누르면 즉시 프로젝트에 합류합니다.
              </div>
            </div>
          ) : (
            <>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">이름 *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="홍길동"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">이메일 *</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="user@company.co.kr"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">소속 / 부서</label>
                <input
                  type="text"
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  placeholder="예: 정보화팀 / 협력사 PM"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">비밀번호 (6자 이상) *</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </>
          )}

          {submitError && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {submitError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full flex items-center justify-center gap-2 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            <UserPlus className="h-4 w-4" />
            {submitting ? '처리 중...' : info.currentUser ? '프로젝트 합류하기' : '계정 생성 및 합류하기'}
          </button>
        </form>

        {!info.currentUser && (
          <p className="mt-4 text-center text-xs text-slate-500">
            이미 계정이 있거나 임직원(사번)이신가요?{' '}
            <Link
              href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}
              className="font-semibold text-emerald-700 hover:underline"
            >
              로그인 후 수락하기
            </Link>
          </p>
        )}
      </div>
    </div>
  )
}
