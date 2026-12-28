// 근거(원본): work-library bf38b8d src/lib/ip-budget.ts — 그대로 이식. 'OPERATOR-HANDOVER §6'은 이 저장소의 docs/login-throttle-ops.md에 해당.
/**
 * IP 단위 예산 승수(헤어핀 NAT) — 3507(dooray-mail-agent `security.js` hairpinMultiplier: 5)과 같은 값.
 *
 * 헤어핀 NAT로 들어온 사내 사용자 여럿은 공유기 사설 주소 하나로 보인다. 그 주소의 **IP 단위 버킷 한도만** 5배로 준다.
 *  - 계정(사번·아이디·이메일) 단위 한도와 전역 한도에는 곱하지 않는다(대입 방어의 1·2차는 그대로).
 *  - 적용처: 한도 버킷의 IP 쪽 + 로그인 게이트의 IP당 자리(src/lib/login-gate.ts). 게이트 전체 자리 수는 늘리지 않는다.
 *  - **특권 없음**: 이 주소는 사내망으로 취급하지 않는다(같은 경로로 인터넷 요청도 들어온다). 이 모듈은 한도 숫자만 바꾸며,
 *    인가·관리자 경로·면제 판단에 쓰면 안 된다(tests/unauth-exposure.test.ts가 사용처를 고정).
 *  - 사칭 불가: 클라이언트 IP는 소켓 원격 주소(peer-addr preload)로만 판정하고 X-Forwarded-For 등 헤더는 무시한다.
 *    이 주소는 공유기 안쪽에서 헤어핀으로 들어온 연결에만 붙으므로 외부에서 헤더로 만들어 5배 예산을 얻을 수 없다.
 *    (TRUST_PROXY=1 배치라면 앞단 프록시가 XFF를 덮어써야 한다 — OPERATOR-HANDOVER §6.)
 */
export const HAIRPIN_NAT_ADDR = '192.168.0.1'
export const HAIRPIN_IP_BUDGET_MULTIPLIER = 5

/** IP 단위 버킷의 한도. 헤어핀 주소면 승수를 곱하고, 그 밖(IP 모름 포함)은 그대로. */
export function ipBudget(limit: number, ip: string | null): number {
  return ip === HAIRPIN_NAT_ADDR ? limit * HAIRPIN_IP_BUDGET_MULTIPLIER : limit
}
