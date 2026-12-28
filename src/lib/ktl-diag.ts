/**
 * 그룹웨어 연결 실패 원인 분류·로그(결정 F, 2026-12-28 — 이 저장소 고유, 원본에 없음).
 * 사용자 응답은 바뀌지 않는다(전부 unreachable → 503 일시 오류, 실패 횟수 미차감, 사번당 30분 10회 연결 실패 상한).
 * 서버 로그에만 원인을 한 줄 남긴다: dns / tls / timeout / connect / http / parse.
 * 로그에 사번·비밀번호·OTP·키·요청 본문을 넣지 않는다 — 엔드포인트 이름(경로 마지막 조각)·HTTP 상태·오류 코드만.
 */
export type UpstreamFailureCause = 'dns' | 'tls' | 'timeout' | 'connect' | 'http' | 'parse'

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME', 'EAI_FAIL'])
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const TLS_CODE = /^(CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH|ERR_CERT)/

type ErrLike = { name?: unknown; code?: unknown; cause?: unknown; message?: unknown }

/** 오류와 그 cause 사슬(undici fetch는 TypeError('fetch failed').cause에 실제 오류를 둔다)에서 코드 목록을 모은다. */
function chain(err: unknown): ErrLike[] {
  const out: ErrLike[] = []
  let cur: unknown = err
  for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
    out.push(cur as ErrLike)
    cur = (cur as ErrLike).cause
  }
  return out
}

/** 전송 계층 오류 분류. aborted = 우리 타이머(UPSTREAM_TIMEOUT_MS)가 끊었는가. 첫 번째 일치하는 코드를 오류 코드로 돌려준다. */
export function classifyTransportError(err: unknown, aborted = false): { cause: UpstreamFailureCause; code: string | null } {
  const errs = chain(err)
  const codes = errs.map((e) => (typeof e.code === 'string' ? e.code : null)).filter((c): c is string => !!c)
  const names = errs.map((e) => (typeof e.name === 'string' ? e.name : ''))
  const first = (pred: (c: string) => boolean) => codes.find(pred) ?? null
  if (aborted || names.some((n) => n === 'AbortError' || n === 'TimeoutError')) return { cause: 'timeout', code: first((c) => TIMEOUT_CODES.has(c)) }
  const dns = first((c) => DNS_CODES.has(c))
  if (dns) return { cause: 'dns', code: dns }
  const tls = first((c) => TLS_CODE.test(c))
  if (tls) return { cause: 'tls', code: tls }
  const to = first((c) => TIMEOUT_CODES.has(c))
  if (to) return { cause: 'timeout', code: to }
  return { cause: 'connect', code: codes[0] ?? null }
}

/** 응답은 받았지만 unreachable로 분류된 경우: 2xx가 아니면 http, 2xx인데 JSON 객체가 아니면 parse. */
export function classifyResponseFailure(status: number): UpstreamFailureCause {
  return status < 200 || status >= 300 ? 'http' : 'parse'
}

/** 한 줄 로그. url에서는 경로 마지막 조각만 남긴다(쿼리·호스트 정보 최소화, 사번은 헤더·본문에만 있으므로 들어가지 않음). */
export function logUpstreamFailure(cause: UpstreamFailureCause, url: string, detail: { status?: number; code?: string | null } = {}): string {
  let endpoint = 'unknown'
  try {
    endpoint = new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'unknown'
  } catch {
    /* 무시 */
  }
  const parts = [`[ktl] 그룹웨어 연결 실패 cause=${cause}`, `endpoint=${endpoint}`]
  if (detail.status !== undefined) parts.push(`status=${detail.status}`)
  if (detail.code) parts.push(`code=${String(detail.code).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40)}`)
  const line = parts.join(' ')
  console.warn(line)
  return line
}
