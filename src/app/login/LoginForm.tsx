'use client'

/**
 * 로그인 화면.
 *  - '임직원(사번)' 탭(기본): KTL 그룹웨어 사원번호·비밀번호 → Google OTP 2단계(/api/auth/ktl/login → /api/auth/ktl/otp).
 *    (KTL_AUTH_AES_KEY는 기동 필수라 이 탭은 항상 보인다.)
 *  - '이메일' 탭: 기존 이메일·비밀번호 로그인(/api/auth/login).
 *  - 모든 요청은 fetch + JSON(서버가 Content-Type·Origin을 검사 — CSRF). 오류 본문은 { error }(거부는 서버 고정 문구).
 *  - next는 서버에서 같은 출처 경로로 검사한 값(src/lib/next-path.ts).
 * 근거(원본 UX): projects/work-library/src/app/login/LoginForm.tsx (KTL 2단계 부분)
 */
import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { FileSpreadsheet, IdCard, Lock, Mail } from 'lucide-react'

type Tab = 'ktl' | 'email'

type Json = { ok?: boolean; error?: string }

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; json: Json }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as Json
  return { ok: res.ok && json.ok !== false, json }
}

const INPUT =
  'w-full rounded-lg border border-slate-300 pl-9 pr-3 py-2 text-sm focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-200'
const LABEL = 'block text-xs font-semibold text-slate-700 mb-1.5'
const PRIMARY =
  'w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 transition'

export function LoginForm({ next }: { next: string }) {
  const router = useRouter()
  const [tab, setTab] = useState<Tab>('ktl')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  // 이메일 로그인
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  // 임직원(KTL) 로그인
  const [loginId, setLoginId] = useState('')
  const [ktlPassword, setKtlPassword] = useState('')
  const [ktlStep, setKtlStep] = useState<1 | 2>(1)
  const [otp, setOtp] = useState('')
  const otpRef = useRef<HTMLInputElement>(null)

  function goNext() {
    router.push(next)
    router.refresh()
  }

  function switchTab(t: Tab) {
    setTab(t)
    setError('')
  }

  async function handleEmailSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const { ok, json } = await postJson('/api/auth/login', { email, password })
      if (!ok) {
        setError(json.error || '로그인에 실패했습니다.')
        return
      }
      goNext()
    } catch {
      setError('서버와 통신할 수 없습니다.')
    } finally {
      setLoading(false)
    }
  }

  async function handleKtlStep1(e: React.FormEvent) {
    e.preventDefault()
    if (loading) return
    setError('')
    setLoading(true)
    try {
      const { ok, json } = await postJson('/api/auth/ktl/login', { loginId: loginId.trim(), password: ktlPassword })
      if (!ok) {
        setError(json.error ?? '로그인에 실패했습니다.')
        return
      }
      setKtlPassword('')
      setOtp('')
      setKtlStep(2)
      setTimeout(() => otpRef.current?.focus(), 50)
    } catch {
      setError('인증 서버에 연결할 수 없습니다.')
    } finally {
      setLoading(false)
    }
  }

  async function handleKtlStep2(e: React.FormEvent) {
    e.preventDefault()
    if (loading) return
    setError('')
    setLoading(true)
    try {
      const { ok, json } = await postJson('/api/auth/ktl/otp', { loginId: loginId.trim(), otp: otp.trim() })
      if (!ok) {
        setError(json.error ?? 'OTP 확인에 실패했습니다.')
        return
      }
      goNext()
    } catch {
      setError('인증 서버에 연결할 수 없습니다.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 px-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
        <div className="flex items-center gap-3 mb-6">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
            <FileSpreadsheet className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-900">WBS Hub</h1>
            <p className="text-xs text-slate-500">
              정보시스템 · 인프라 구축 사업 WBS 협업 포털
            </p>
          </div>
        </div>

        <div className="mb-5 flex rounded-lg bg-slate-100 p-1" role="tablist" aria-label="로그인 방식">
            {(
              [
                ['ktl', '임직원(사번)'],
                ['email', '이메일'],
              ] as const
            ).map(([t, text]) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                onClick={() => switchTab(t)}
                className={`flex-1 rounded-md py-2 text-sm font-semibold transition ${
                  tab === t ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {text}
              </button>
            ))}
        </div>

        {error && (
          <div role="alert" className="mb-4 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
            {error}
          </div>
        )}

        {tab === 'ktl' ? (
          ktlStep === 1 ? (
            <form onSubmit={handleKtlStep1} className="space-y-4">
              <div>
                <label htmlFor="ktl-login-id" className={LABEL}>사원번호</label>
                <div className="relative">
                  <IdCard className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="ktl-login-id"
                    required
                    autoFocus
                    autoComplete="username"
                    spellCheck={false}
                    value={loginId}
                    onChange={(e) => setLoginId(e.target.value)}
                    placeholder="사원번호"
                    className={INPUT}
                  />
                </div>
              </div>
              <div>
                <label htmlFor="ktl-password" className={LABEL}>그룹웨어 비밀번호</label>
                <div className="relative">
                  <Lock className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="ktl-password"
                    type="password"
                    required
                    autoComplete="current-password"
                    value={ktlPassword}
                    onChange={(e) => setKtlPassword(e.target.value)}
                    placeholder="그룹웨어 비밀번호"
                    className={INPUT}
                  />
                </div>
              </div>
              <button type="submit" disabled={loading} className={PRIMARY}>
                {loading ? '계정 확인 중...' : '계속 →'}
              </button>
              <p className="text-center text-xs text-slate-500">
                사내 그룹웨어 계정(사번·비밀번호 + Google OTP)으로 로그인합니다. 비밀번호 재설정은 그룹웨어에서 하세요.
              </p>
            </form>
          ) : (
            <form onSubmit={handleKtlStep2} className="space-y-4">
              <p className="text-center text-sm text-slate-600">
                <strong className="text-slate-900">{loginId.trim()}</strong> 확인 완료. Google OTP 앱의 6자리 코드를 입력하세요.
              </p>
              <input
                ref={otpRef}
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                maxLength={10}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                aria-label="Google OTP 인증번호"
                placeholder="000000"
                className="block w-full rounded-lg border border-slate-300 py-2.5 text-center font-mono text-2xl tracking-[0.5em] text-slate-900 placeholder:text-slate-300 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-200"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setKtlStep(1)
                    setOtp('')
                    setError('')
                  }}
                  className="flex-1 rounded-lg border border-slate-300 bg-white py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                >
                  이전
                </button>
                <button type="submit" disabled={loading || otp.length < 4} className={`${PRIMARY} flex-1`}>
                  {loading ? '확인 중...' : '로그인'}
                </button>
              </div>
            </form>
          )
        ) : (
          <form onSubmit={handleEmailSubmit} className="space-y-4">
            <div>
              <label htmlFor="login-email" className={LABEL}>이메일</label>
              <div className="relative">
                <Mail className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className={INPUT}
                />
              </div>
            </div>

            <div>
              <label htmlFor="login-password" className={LABEL}>비밀번호</label>
              <div className="relative">
                <Lock className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-password"
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className={INPUT}
                />
              </div>
            </div>

            <button type="submit" disabled={loading} className={PRIMARY}>
              {loading ? '로그인 중...' : '로그인'}
            </button>
          </form>
        )}

        <div className="mt-6 rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs text-slate-600 leading-relaxed">
          임직원은 사원번호로 바로 로그인할 수 있습니다(첫 로그인 시 계정 자동 생성, 이름은 「내 정보」에서 수정). 
          프로젝트 참여는 PM에게 <strong>프로젝트 초대 링크</strong>를 요청하거나 관리자에게 계정 발급을 요청하세요.
        </div>
      </div>
    </div>
  )
}
