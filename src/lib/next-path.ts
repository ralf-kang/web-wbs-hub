/**
 * 로그인 후 이동 경로(`?next=`) 검사 — 같은 출처의 경로만 허용, 아니면 '/'.
 * 기준 문서 §8-7: 원본(work-library)은 "`/`로 시작하고 `//`로 시작하지 않음"만 봐서 `/\evil.example` 형태가
 * 오픈 리다이렉트가 될 수 있다 → 그대로 옮기지 않고 아래 규칙으로 강화했다.
 *  1) 문자열이고 '/'로 시작
 *  2) '//' 시작 거부(프로토콜 상대 URL), 백슬래시는 위치와 무관하게 거부(브라우저가 '/'로 바꿔 해석)
 *  3) 제어문자(U+0000~U+001F, U+007F) 거부 — URL 파서가 탭·개행을 지워 '/\t/evil' → '//evil'이 된다
 *  4) new URL(next, 'http://x.invalid')의 origin이 그대로인지 확인(남은 변형 방어)
 */
const BASE = 'http://x.invalid'

export function safeNextPath(raw: unknown): string {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048) return '/'
  if (!v.startsWith('/') || v.startsWith('//')) return '/'
  if (v.includes('\\')) return '/'
  if (/[\u0000-\u001f\u007f]/.test(v)) return '/'
  let u: URL
  try {
    u = new URL(v, BASE)
  } catch {
    return '/'
  }
  if (u.origin !== BASE) return '/'
  return v
}
