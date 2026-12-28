// 근거(원본): projects/work-library/src/lib/request-guard.ts — 그대로 이식(KTL 인증 라우트의 CSRF·로그인 CSRF 방어선).
/**
 * 인증 라우트(send-code/verify-code)용 요청 검사(순수 함수, CSRF·로그인 CSRF 방어선).
 *  - Content-Type: application/json 필수(폼 POST 차단).
 *  - Origin(없으면 Referer)의 host가 요청 Host와 일치해야 한다. 둘 다 없으면 거부.
 *    TRUST_PROXY=1이면 x-forwarded-host를 우선 비교 대상으로 쓴다.
 */
type H = { get(name: string): string | null }

export function checkJsonSameOrigin(headers: H, env: Record<string, string | undefined> = process.env): { ok: true } | { ok: false; status: 415 | 403 } {
  const ct = headers.get('content-type') ?? ''
  if (!/^application\/json\s*(;|$)/i.test(ct)) return { ok: false, status: 415 }
  const source = headers.get('origin') ?? headers.get('referer')
  if (!source) return { ok: false, status: 403 }
  let sourceHost: string
  try {
    sourceHost = new URL(source).host.toLowerCase()
  } catch {
    return { ok: false, status: 403 }
  }
  const host = ((env.TRUST_PROXY === '1' ? headers.get('x-forwarded-host') : null) ?? headers.get('host') ?? '').split(',')[0].trim().toLowerCase()
  return host && host === sourceHost ? { ok: true } : { ok: false, status: 403 }
}

/** Content-Length가 max 바이트를 넘으면 true(본문을 읽기 전 선검사). 헤더가 없거나 이상하면 false(이후 본문 길이 검사가 막는다). */
export function exceedsContentLength(headers: H, max: number): boolean {
  const n = Number(headers.get('content-length'))
  return Number.isFinite(n) && n > max
}
