// 근거(원본): work-library bf38b8d src/lib/email.ts — 그대로 이식(normalizeEmail·emailDomain).
/**
 * 이메일 정규화 — 앱 전체에서 이메일을 키로 쓰는 모든 곳(User.email, OtpCode.recipient, RateLimitBucket 키,
 * 허용 도메인 판정)은 반드시 이 함수 하나만 거친다. Edge 안전(의존성 없음).
 *
 * 규칙: NFKC 정규화(전각 문자 → 반각) → 앞뒤 공백 제거 → 소문자. 형식이 이상하면 null.
 * (예외: prisma/seed.ts는 단독 컴파일 제약으로 같은 규칙을 인라인으로 복제한다 — 규칙을 바꾸면 함께 고칠 것. tests/email-domains.test.ts가 둘의 일치를 검사한다.)
 */
// 엄격 ASCII(RFC 5322 atext 부분집합): `, ; < > " ( ) [ ] : \` 와 공백은 구조상 거부 — 헤더 주입·다중 수신자 방지(HIGH-1).
// 한글 등 비ASCII 주소(SMTPUTF8/IDN)는 지원하지 않는다.
const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const e = raw.normalize('NFKC').trim().toLowerCase()
  if (e.length === 0 || e.length > 254) return null
  const at = e.indexOf('@')
  if (at < 1 || at !== e.lastIndexOf('@')) return null
  if (!LOCAL.test(e.slice(0, at)) || !DOMAIN.test(e.slice(at + 1))) return null
  return e
}

/** 정규화된 이메일의 도메인 부분. */
export function emailDomain(normalizedEmail: string): string {
  return normalizedEmail.slice(normalizedEmail.lastIndexOf('@') + 1)
}
