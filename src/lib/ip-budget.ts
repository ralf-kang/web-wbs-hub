// 근거(원본): work-library bf38b8d src/lib/ip-budget.ts — 이식. 추가: 아래 클러스터 내부 대역 완화(LOGIN_IP_INTERNAL_CIDRS, 원본에 없음). 'OPERATOR-HANDOVER §6'은 이 저장소의 docs/login-throttle-ops.md에 해당.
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
import { MIN_PREFIX_V4, MIN_PREFIX_V6, cachedCidrList, parseCidrList, type CidrList } from './cidr'

export const HAIRPIN_NAT_ADDR = '192.168.0.1'
export const HAIRPIN_IP_BUDGET_MULTIPLIER = 5

/** IP 단위 버킷의 한도. 헤어핀 주소면 승수를 곱하고, 그 밖(IP 모름 포함)은 그대로. */
export function ipBudget(limit: number, ip: string | null): number {
  return ip === HAIRPIN_NAT_ADDR ? limit * HAIRPIN_IP_BUDGET_MULTIPLIER : limit
}

// ── 클러스터 내부 대역 완화(SNAT 대비, 2026-12-28 총괄 결정) ─────────────────────────────────────────────
/**
 * LOGIN_IP_INTERNAL_CIDRS(쉼표 구분 CIDR)에 드는 소켓 주소는 **IP 단위 한도를 적용하지 않는다**:
 *  - 한도 버킷 `login-fail:<scope>:ip:<IP>`를 만들지도 세지도 않는다(src/lib/login-throttle.ts wideKeys).
 *  - 로그인 게이트의 IP당 자리(maxPerIp) 상한을 걸지 않는다(src/lib/login-gate.ts). 게이트 전체 자리(동시 수·대기열)는 그대로.
 *  - 판정은 attemptLogin 한 곳에서 호출측 env(라우트의 deps.env, 기본 process.env)로 하고, 내부 대역이면 IP를 null로 넘긴다.
 *  - 식별자(사번·이메일) 한도와 전역 한도는 그대로다 — 대입 방어의 주 장치.
 * 왜: Service가 NodePort + externalTrafficPolicy: Cluster면 다른 노드로 넘길 때 SNAT되어 모든 사용자가 노드·CNI 주소 몇 개로 보인다.
 *   그 주소에 IP 한도(10분 30회·동시 4자리)를 걸면 직원 전체가 한 IP 몫을 나눠 쓰게 되어 공격자 1명이 전사 로그인을 막을 수 있다.
 * 기본값 = 비어 있음(기존 동작 그대로). k8s 흔한 대역(10.0.0.0/8 등)을 기본으로 넣지 않는다 — 실제 배치의 SNAT 주소를 모른 채 넓게 면제하면
 *   사내·VPN 사용자까지 IP 한도 밖으로 빠진다. 기동 로그의 클라이언트 IP를 보고 운영자가 좁게 지정한다.
 * 헤어핀 5배(ipBudget)와의 관계: 내부 대역 판정이 먼저다. 헤어핀 주소가 내부 대역에 들면 5배가 아니라 IP 한도 자체를 적용하지 않는다.
 * 안전장치: 잘못된 값은 무시(기동 로그에 경고), 너무 넓은 접두(IPv4 /8 미만, IPv6 /32 미만, IPv4-mapped 범위 전체를 덮는 IPv6 표기 — 예: 0.0.0.0/0, ::/32)도 무시한다(src/lib/cidr.ts).
 * 특권 없음: 이 판정은 한도 숫자에만 쓴다. 인가·관리자 판단에 쓰면 안 된다.
 * 판정 대상은 src/lib/client-ip.ts가 정한 클라이언트 IP다(소켓 주소, 또는 소켓 상대가 TRUSTED_PROXY_CIDRS인 tls-edge일 때 전달 헤더의 사용자 주소).
 * 신뢰할 프록시(TRUSTED_PROXY_CIDRS)와는 다른 설정이다 — 이 목록은 헤더를 믿게 하지 않는다.
 */
export const INTERNAL_CIDRS_ENV = 'LOGIN_IP_INTERNAL_CIDRS'
export type InternalCidrs = CidrList
/** LOGIN_IP_INTERNAL_CIDRS 파싱(형식 규칙은 src/lib/cidr.ts). */
export const parseInternalCidrs = parseCidrList
const cachedInternal = cachedCidrList()
const current = (env: Record<string, string | undefined>) => cachedInternal(env[INTERNAL_CIDRS_ENV])

/** 이 주소에 IP 단위 한도(버킷·게이트 IP당 자리)를 건너뛰는가. IP를 모르면(null) false(그때는 원래부터 IP 한도가 없다). */
export function isInternalIp(ip: string | null, env: Record<string, string | undefined> = process.env): boolean {
  return ip !== null && current(env).contains(ip)
}

/** 기동 로그용 안내(설정이 비면 null). 값은 비밀이 아니다. */
export function internalCidrsNotice(env: Record<string, string | undefined> = process.env): string | null {
  const p = current(env)
  if (p.valid.length === 0 && p.invalid.length === 0) return null
  const parts = [`[auth] ${INTERNAL_CIDRS_ENV}: IP 단위 로그인 한도 제외 대역 = ${p.valid.join(', ') || '(없음)'}`]
  if (p.invalid.length) parts.push(`무시한 값 = ${p.invalid.join(', ')}(형식 오류 또는 IPv4 /${MIN_PREFIX_V4}·IPv6 /${MIN_PREFIX_V6}보다 넓음)`)
  return parts.join(' / ')
}
