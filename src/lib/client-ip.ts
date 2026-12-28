// 근거(원본): work-library bf38b8d src/lib/client-ip.ts — 이식. 차이: 헤더·표식 이름 wl → wbs, SMTP 경고 함수 제외(이 서비스는 SMTP 없음),
// 그리고 2026-12-28 총괄 결정 B로 (1) 신뢰할 프록시(TRUSTED_PROXY_CIDRS) 판정 추가, (2) IP를 모를 때 503(fail closed) 제거.
/**
 * 클라이언트 IP 결정(순수 함수). 판정 모드는 ipSourceMode() 하나로 정한다.
 *
 *  - 'proxy'  (TRUST_PROXY=1): 앱 앞에 반드시 프록시가 있는 배치 전용. x-forwarded-for의 **가장 오른쪽 값**(TRUST_PROXY_HOPS=N이면 오른쪽에서 N번째).
 *    직접 게시(NodePort·Docker 포트)에서 켜면 클라이언트가 XFF로 IP를 사칭할 수 있다 — Tanzu 배치에서는 켜지 않는다.
 *  - 'socket' (그 밖 전부 — 기본): 소켓 원격 주소(scripts/peer-addr-preload.cjs가 PEER_ADDR_HEADER에 덮어씀, 표식이 있을 때만 믿음).
 *    **소켓 상대가 TRUSTED_PROXY_CIDRS(예: tls-edge 주소)에 들 때만** 전달 헤더(X-Forwarded-For 오른쪽 값, 없으면 X-Real-IP)를 사용자 주소로 쓴다.
 *    tls-edge(nginx)는 두 헤더를 사용자 주소로 **덮어쓰므로** 그 값은 위조할 수 없다. 밖에서 http로 직접 들어온 요청의 XFF는 무시한다.
 *    주의: externalTrafficPolicy: Cluster의 SNAT 때문에 직접 요청도 소켓 주소가 노드·게이트웨이(클러스터 내부 대역)로 보일 수 있다.
 *    그래서 "내부 대역이면 헤더를 믿는다"는 규칙은 쓰지 않는다(사칭 허용). TRUSTED_PROXY_CIDRS에는 tls-edge 주소만 정확히 넣는다 — 확인 전에는 비워 둔다.
 *    LOGIN_IP_INTERNAL_CIDRS(src/lib/ip-budget.ts, IP 한도 완화)와는 별개 설정이다.
 * IP를 모르면(null — preload 없음, 신뢰 프록시인데 헤더 없음) 호출측은 **IP 단위 한도만 건너뛴다**(로그인을 막지 않는다, 결정 B).
 * 사번·이메일(식별자) 한도와 전역 한도가 주 장치다.
 *
 * 특수 주소 면제 없음(의도): 헤어핀·게이트웨이 주소도 일반 IP와 똑같이 센다(예외는 ip-budget.ts의 헤어핀 5배·내부 대역 설정뿐).
 */
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const IPV6 = /^[0-9a-f:]+$/i

/** scripts/peer-addr-preload.cjs와 같은 값(tests/peer-addr.test.ts가 대조). */
export const PEER_ADDR_HEADER = 'x-wbs-peer-addr'
export const PEER_ADDR_HOOK_MARK = Symbol.for('wbs.peerAddrHook')

import { cachedCidrList } from './cidr'

type Env = Record<string, string | undefined>
export const TRUSTED_PROXY_CIDRS_ENV = 'TRUSTED_PROXY_CIDRS'
const cachedTrusted = cachedCidrList()
/** 소켓 상대가 신뢰할 프록시(tls-edge)인가. 설정이 비면 항상 false(전달 헤더를 전혀 쓰지 않음). */
export function isTrustedProxy(peer: string | null, env: Env = process.env): boolean {
  return peer !== null && cachedTrusted(env[TRUSTED_PROXY_CIDRS_ENV]).contains(peer)
}
type HeaderLike = { get(name: string): string | null }

export type IpSourceMode = 'proxy' | 'socket'

export function ipSourceMode(env: Env = process.env): IpSourceMode {
  return env.TRUST_PROXY === '1' ? 'proxy' : 'socket'
}

/** 이 프로세스에 peer-addr preload가 설치됐는가(기본: globalThis 표식). */
export function peerAddrHookInstalled(g: object = globalThis): boolean {
  return (g as Record<symbol, unknown>)[PEER_ADDR_HOOK_MARK] === true
}

/** IP 문자열 검증·정규화(IPv4-mapped IPv6 → IPv4, 소문자). 아니면 null. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null
  let v = raw.trim().toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v)
  if (mapped) v = mapped[1]
  if (!v || v.length > 45) return null
  if (IPV4.test(v) || (v.includes(':') && IPV6.test(v))) return v
  return null
}

export function getClientIp(headers: HeaderLike, env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  if (ipSourceMode(env) === 'proxy') {
    const hops = Math.max(1, parseInt(env.TRUST_PROXY_HOPS ?? '1', 10) || 1)
    const xff = headers.get('x-forwarded-for')
    const parts = xff ? xff.split(',').map((p) => p.trim()) : []
    const picked = parts.length >= hops ? parts[parts.length - hops] : ''
    return normalizeIp(picked)
  }
  // socket: 클라이언트 헤더(XFF 등)는 보지 않는다. preload가 덮어쓴 전용 헤더만, 그것도 preload가 설치된 프로세스에서만.
  if (!hookInstalled) return null
  const peer = normalizeIp(headers.get(PEER_ADDR_HEADER))
  if (!isTrustedProxy(peer, env)) return peer
  // 소켓 상대가 tls-edge: 그 프록시가 덮어쓴 사용자 주소. 없거나 이상하면 모름(null) — 프록시 주소로 대신 세지 않는다(전 사용자 공용 버킷 방지).
  const xff = headers.get('x-forwarded-for')
  const right = xff ? xff.split(',').map((p) => p.trim()).filter(Boolean).pop() : undefined
  return normalizeIp(right) ?? normalizeIp(headers.get('x-real-ip'))
}

/** production인데 IP 판정 수단(preload·TRUST_PROXY)이 없는가 — 이때는 IP 단위 한도 없이 동작한다(경고만, 결정 B). */
export function ipSourceMissing(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): boolean {
  return env.NODE_ENV === 'production' && env.TRUST_PROXY !== '1' && !hookInstalled
}

/** 무인증 인증 경로(로그인·OTP)용 클라이언트 IP. 모르면 null → IP 단위 한도만 건너뛴다(로그인은 막지 않는다). */
export function resolveClientIp(headers: HeaderLike, env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  return getClientIp(headers, env, hookInstalled)
}

/** production 기동 시 IP 판정 방식 경고(정상이면 null). instrumentation.ts가 사용. */
export function trustProxyWarning(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  const out: string[] = []
  if (ipSourceMissing(env, hookInstalled)) {
    out.push('[security] 소켓 주소 preload(peer-addr-preload.cjs)가 로드되지 않았고 TRUST_PROXY도 설정되지 않아 클라이언트 IP를 판정할 수 없습니다 — IP 단위 로그인 한도 없이 동작합니다(사번·이메일·전역 한도는 그대로). 컨테이너 엔트리포인트(docker-entrypoint.sh)로 기동하세요.')
  }
  const t = cachedTrusted(env[TRUSTED_PROXY_CIDRS_ENV])
  if (t.invalid.length) out.push(`[security] ${TRUSTED_PROXY_CIDRS_ENV}에서 무시한 값: ${t.invalid.join(', ')}(형식 오류 또는 너무 넓은 대역)`)
  if (env.TRUST_PROXY === '1' && t.valid.length) out.push(`[security] TRUST_PROXY=1이면 ${TRUSTED_PROXY_CIDRS_ENV}는 쓰이지 않습니다(모든 요청의 XFF를 믿음). 직접 게시 배치라면 TRUST_PROXY를 끄세요.`)
  return out.length ? out.join('\n') : null
}

/** production에서 IP 판정 방식이 정상일 때의 기동 안내(경고 아님). 없으면 null. */
export function ipSourceNotice(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  if (env.NODE_ENV !== 'production') return null
  if (env.TRUST_PROXY === '1') return `[auth] 클라이언트 IP = x-forwarded-for 오른쪽에서 ${Math.max(1, parseInt(env.TRUST_PROXY_HOPS ?? '1', 10) || 1)}번째(TRUST_PROXY=1)`
  if (!hookInstalled) return null
  const t = cachedTrusted(env[TRUSTED_PROXY_CIDRS_ENV])
  if (t.valid.length) return `[auth] 클라이언트 IP = 소켓 원격 주소(peer-addr preload). 소켓 상대가 신뢰 프록시(${t.valid.join(', ')})일 때만 X-Forwarded-For/X-Real-IP 사용`
  return '[auth] 클라이언트 IP = 소켓 원격 주소(peer-addr preload) — 전달 헤더(x-forwarded-for 등)는 무시(TRUSTED_PROXY_CIDRS 비어 있음)'
}
