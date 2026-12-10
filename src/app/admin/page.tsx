'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, Copy, KeyRound, Shield, UserPlus } from 'lucide-react'

interface AdminUserRow {
  id: string
  email: string
  name: string
  department: string | null
  systemRole: 'ADMIN' | 'USER'
  isActive: boolean
  mustChangePassword: boolean
  createdAt: string
  _count: { memberships: number }
}

export default function AdminUsersPage() {
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [department, setDepartment] = useState('')
  const [systemRole, setSystemRole] = useState<'USER' | 'ADMIN'>('USER')
  const [tempPassword, setTempPassword] = useState('')
  const [issuedBanner, setIssuedBanner] = useState<{ email: string; password: string } | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function loadUsers() {
    try {
      const res = await fetch('/api/admin/users')
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '사용자 목록 조회 실패')
      setUsers(data.users)
    } catch (err) {
      setError(err instanceof Error ? err.message : '오류가 발생했습니다.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    fetch('/api/admin/users')
      .then(async (res) => {
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || '사용자 목록 조회 실패')
        if (active) setUsers(data.users)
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
  }, [])

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setSubmitting(true)
    try {
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          name,
          department: department || undefined,
          systemRole,
          tempPassword: tempPassword || undefined,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '계정 발급 실패')
      setIssuedBanner({ email: data.user.email, password: data.issuedPassword })
      setEmail('')
      setName('')
      setDepartment('')
      setTempPassword('')
      await loadUsers()
    } catch (err) {
      setError(err instanceof Error ? err.message : '계정 발급 실패')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleResetPassword(userId: string, userEmail: string) {
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetPassword: true }),
    })
    const data = await res.json()
    if (res.ok && data.issuedPassword) {
      setIssuedBanner({ email: userEmail, password: data.issuedPassword })
      await loadUsers()
    }
  }

  async function handleToggleActive(userId: string, currentActive: boolean) {
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: !currentActive }),
    })
    if (res.ok) await loadUsers()
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              프로젝트 목록
            </Link>
            <div className="flex items-center gap-2">
              <Shield className="h-5 w-5 text-emerald-600" />
              <h1 className="text-lg font-bold text-slate-900">사용자 계정 관리</h1>
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-6 space-y-6">
        {issuedBanner && (
          <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 flex items-center justify-between gap-4">
            <div className="text-sm text-emerald-950">
              <strong>계정/비밀번호 발급 완료:</strong>{' '}
              <span className="font-mono">{issuedBanner.email}</span> / 임시 비밀번호:{' '}
              <code className="rounded bg-white px-2 py-0.5 font-mono font-bold text-emerald-800 border border-emerald-200">
                {issuedBanner.password}
              </code>
              <span className="ml-2 text-xs text-emerald-700">(최초 로그인 후 비밀번호 변경 권장)</span>
            </div>
            <button
              type="button"
              onClick={() => navigator.clipboard.writeText(`이메일: ${issuedBanner.email}\n임시 비밀번호: ${issuedBanner.password}`)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 shrink-0"
            >
              <Copy className="h-3.5 w-3.5" />
              복사
            </button>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 className="text-sm font-bold text-slate-900 mb-4 flex items-center gap-2">
            <UserPlus className="h-4 w-4 text-emerald-600" />
            신규 계정 발급
          </h2>
          <form onSubmit={handleCreateUser} className="grid grid-cols-1 md:grid-cols-6 gap-3">
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="이메일 *"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm md:col-span-2"
            />
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="이름 *"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <input
              type="text"
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              placeholder="소속/부서"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <input
              type="text"
              value={tempPassword}
              onChange={(e) => setTempPassword(e.target.value)}
              placeholder="임시비번(자동생성)"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <div className="flex gap-2">
              <select
                value={systemRole}
                onChange={(e) => setSystemRole(e.target.value as 'USER' | 'ADMIN')}
                className="rounded-lg border border-slate-300 px-2 py-2 text-sm"
              >
                <option value="USER">일반</option>
                <option value="ADMIN">관리자</option>
              </select>
              <button
                type="submit"
                disabled={submitting}
                className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                발급
              </button>
            </div>
          </form>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white overflow-hidden shadow-xs">
          <table className="w-full text-sm text-left">
            <thead className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
              <tr>
                <th className="px-4 py-3">이름</th>
                <th className="px-4 py-3">이메일</th>
                <th className="px-4 py-3">소속</th>
                <th className="px-4 py-3">시스템 권한</th>
                <th className="px-4 py-3">참여 프로젝트</th>
                <th className="px-4 py-3">상태</th>
                <th className="px-4 py-3 text-right">관리</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                    불러오는 중...
                  </td>
                </tr>
              ) : (
                users.map((u) => (
                  <tr key={u.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-slate-900">{u.name}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{u.email}</td>
                    <td className="px-4 py-3 text-slate-600">{u.department || '-'}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${
                          u.systemRole === 'ADMIN'
                            ? 'bg-purple-100 text-purple-800'
                            : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {u.systemRole}
                      </span>
                    </td>
                    <td className="px-4 py-3 tabular-nums text-slate-600">{u._count.memberships}개</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${
                          u.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                        }`}
                      >
                        {u.isActive ? '활성' : '비활성'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right space-x-2">
                      <button
                        type="button"
                        onClick={() => handleResetPassword(u.id, u.email)}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        <KeyRound className="h-3 w-3" />
                        비번 초기화
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleActive(u.id, u.isActive)}
                        className="rounded border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        {u.isActive ? '비활성화' : '활성화'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      </main>
    </div>
  )
}
