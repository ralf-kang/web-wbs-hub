/**
 * KTL 그룹웨어 인증 API 클라이언트(사번·비밀번호 → Google OTP).
 * 근거(원본): work-library bf38b8d src/lib/auth/ktl.ts — 원본과 같게 유지한다(3분류·엄격한 성공 판정·AES 규격).
 * 예외: `// [wbs-diag]` 표시 줄만 추가(결정 F — 연결 실패 원인 로그, 응답·분류는 그대로). tests/auth-ktl.test.ts가 표시 줄을 걷어 낸 본문을 원본 해시와 대조한다.
 * 그룹웨어 거부 메시지(extractMessage)는 라우트가 응답에 쓰지 않는다 — 거부 응답은 src/lib/auth-messages.ts 고정 문구.
 * KTL_AUTH_AES_KEY가 없으면 임직원 라우트가 이 파일을 부르기 전에 503(결정 E, src/lib/auth-handlers.ts ktlKeyConfigured). 코드 기본값 없음.
 */
import { createCipheriv } from 'node:crypto'
import { classifyResponseFailure, classifyTransportError, logUpstreamFailure } from './ktl-diag' // [wbs-diag]

export const UPSTREAM_TIMEOUT_MS = 10_000

export function getKtlBaseUrl(): string {
  return (process.env.KTL_AUTH_BASE_URL?.trim() || 'https://mobile.ktl.re.kr').replace(/\/+$/, '')
}

export const KTL_AES_KEY_MISSING_MESSAGE =
  'KTL_AUTH_AES_KEY 환경변수가 설정되어 있지 않습니다. 그룹웨어 인증 API와 합의된 키를 env로 주입하세요(코드 기본값 없음).'

/** 그룹웨어 AES 키(env 필수). 미설정·공백이면 예외 — 기본값으로 대체하지 않는다. */
export function getAesKeyString(): string {
  const v = process.env.KTL_AUTH_AES_KEY?.trim()
  if (!v) throw new Error(KTL_AES_KEY_MISSING_MESSAGE)
  return v
}

/** 키 문자열의 UTF-8 앞 16바이트 (부족하면 0 패딩) — KTL 그룹웨어 WebCrypto 규격과 동일 */
export function deriveKey16(keyString: string): Buffer {
  const out = Buffer.alloc(16)
  Buffer.from(keyString, 'utf8').subarray(0, 16).copy(out)
  return out
}

/**
 * KTL 그룹웨어 인증 API 규격: AES-128-CBC, key = iv = deriveKey16(x), PKCS7, base64 출력
 */
export function encryptField(plain: string, keyString?: string): string {
  const key = deriveKey16(keyString ?? getAesKeyString())
  const cipher = createCipheriv('aes-128-cbc', key, key)
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64')
}

export function safeJsonParse(text: string | null | undefined): unknown {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 그룹웨어 응답 성공 판정 — 최상위 `Success` 가 불리언 true 이거나,
 * 문자열을 trim·소문자화한 값이 정확히 "true" 일 때만 성공(KTL 은 Success 를 문자열로 돌려준다).
 * 숫자 1, 문자열 "1"/"ok"/"y", 다른 키(success/result/ok)는 모두 실패로 본다(오판정으로 인증 통과 방지).
 */
export function isSuccessBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const v = (body as Record<string, unknown>).Success
  if (v === true) return true
  return typeof v === 'string' && v.trim().toLowerCase() === 'true'
}

export function extractMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const o = body as Record<string, unknown>
  const m = o.Message ?? o.message ?? o.msg ?? o.Results ?? null
  if (typeof m !== 'string') return null
  const t = m.trim()
  return t ? t.slice(0, 200) : null
}

export type UpstreamResult =
  | { ok: true }
  | { ok: false; kind: 'rejected' | 'unreachable'; message: string }

const UNREACHABLE_MESSAGE = '인증 서버에 연결할 수 없습니다.'

/**
 * 그룹웨어 응답 3분류(이 저장소 고유 판정).
 *  - ok         : HTTP 2xx **그리고** 본문 `Success`가 불리언 true 또는 문자열 "true"(trim·소문자)
 *  - rejected   : HTTP 2xx + JSON 객체인데 성공이 아님. 실측 진짜 거부는 HTTP 200 `{"Success":"false","Results":[]}`
 *  - unreachable: 전송 계층 오류·타임아웃, **2xx가 아닌 응답(5xx·4xx), HTML 등 JSON 객체가 아닌 본문**
 * 참고: dooray-mail-agent `src/auth-ktl.js`는 성공/실패 **2분류**이고 문자열 "1"·"ok"도 성공으로 본다(이 파일은 그보다 엄격 — isSuccessBody).
 * 두 구현이 일치하는 것은 "HTTP 200 + `Success` 문자열 "false"는 거부"라는 결론뿐이다.
 * unreachable은 자격 증명 실패로 세지 않는다(그룹웨어 장애 중 정상 사용자·전사가 잠기지 않게). 대신 2xx 비객체 본문도 여기로 오므로
 * 그 경로가 대입 창이 되지 않게 식별자별 연결 실패 상한(사번당 30분 10회, login-throttle.ts `unreachFails`)에 센다. 순수 함수 — 테스트용 export.
 */
export function classifyUpstream(status: number, text: string): 'ok' | 'rejected' | 'unreachable' {
  if (status < 200 || status >= 300) return 'unreachable'
  const body = safeJsonParse(text)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'unreachable'
  return isSuccessBody(body) ? 'ok' : 'rejected'
}

async function timedCall(url: string, init: RequestInit, failMsg: string): Promise<UpstreamResult> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    const res = await fetch(url, { ...init, signal: ac.signal, cache: 'no-store' })
    const text = await res.text()
    const kind = classifyUpstream(res.status, text)
    if (kind === 'ok') return { ok: true }
    if (kind === 'unreachable') logUpstreamFailure(classifyResponseFailure(res.status), url, { status: res.status }) // [wbs-diag]
    if (kind === 'unreachable') return { ok: false, kind, message: UNREACHABLE_MESSAGE }
    return { ok: false, kind, message: extractMessage(safeJsonParse(text)) ?? failMsg }
  } catch (diagErr) { // [wbs-diag] 원본: `} catch {`
    const d = classifyTransportError(diagErr, ac.signal.aborted) // [wbs-diag]
    logUpstreamFailure(d.cause, url, { code: d.code }) // [wbs-diag]
    return { ok: false, kind: 'unreachable', message: UNREACHABLE_MESSAGE }
  } finally {
    clearTimeout(timer)
  }
}

/** 1단계: 사번 / AD 비밀번호 검증 */
export async function verifyCredentials(loginId: string, password: string): Promise<UpstreamResult> {
  const trimmedId = loginId.trim()
  if (!trimmedId || !password) {
    return { ok: false, kind: 'rejected', message: '사원번호와 비밀번호를 입력해주세요.' }
  }

  const payload = {
    sId: encryptField(trimmedId),
    sPwd: encryptField(password),
  }

  return timedCall(
    `${getKtlBaseUrl()}/labview/api/authenticationuser`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    '사원번호 또는 비밀번호가 올바르지 않습니다.',
  )
}

/** 2단계: Google OTP 검증 */
export async function verifyOtp(loginId: string, pincode: string): Promise<UpstreamResult> {
  const trimmedId = loginId.trim()
  const trimmedPin = pincode.trim()
  if (!trimmedId || !trimmedPin) {
    return { ok: false, kind: 'rejected', message: 'OTP 번호를 입력해주세요.' }
  }

  return timedCall(
    `${getKtlBaseUrl()}/labview/api/googleotp`,
    {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        loginid: trimmedId,
        pincode: trimmedPin,
      },
    },
    'OTP 인증번호가 올바르지 않습니다.',
  )
}

