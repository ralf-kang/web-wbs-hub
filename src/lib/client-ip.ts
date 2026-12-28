// 근거(원본): work-library bf38b8d src/lib/client-ip.ts — 이식. 차이: 헤더·표식 이름 wl → wbs, SMTP 경고 함수 제외(이 서비스는 SMTP 없음),
// 2026-12-28 총괄 결정으로 (1) 신뢰할 프록시(TRUSTED_PROXY_CIDRS) 판정 추가, (2) IP를 모를 때 503(fail closed) 제거, (3) 판정 방식(IpSource) 반환.
/**
 * 접속자 주소 결정(순수 함수). 판정 모드는 ipSourceMode() 하나로 정한다. 주소 기준 한도의 적용 여부는 src/lib/ip-class.ts(공인일 때만).
 *
 *  - 'proxy'  (TRUST_PROXY=1): 앱 앞에 반드시 프록시가 있는 배치 전용. x-forwarded-for의 **가장 오른쪽 값**(TRUST_PROXY_HOPS=N이면 오른쪽에서 N번째).
 *    직접 게시(NodePort·Docker 포트)에서 켜면 클라이언트가 XFF로 IP를 사칭할 수 있다 — Tanzu 배치에서는 켜지 않는다.
 *  - 'socket' (그 밖 전부 — 기본): 소켓 원격 주소(scripts/peer-addr-preload.cjs가 PEER_ADDR_HEADER에 덮어씀, 표식이 있을 때만 믿음).
 *    **소켓 상대가 TRUSTED_PROXY_CIDRS(선택, tls-edge 주소 /32·/128)에 들 때만** 전달 헤더(X-Forwarded-For 오른쪽 값, 없으면 X-Real-IP)를 사용자 주소로 쓴다.
 *    밖에서 http로 직접 들어온 요청의 XFF는 무시한다. SNAT 때문에 직접 요청도 사설 주소로 보일 수 있으므로 "사설이면 헤더를 믿는다"는 규칙은 쓰지 않는다.
 *    **신뢰 프록시가 전달 헤더 없이 보내면 프록시 주소로 판정**한다(사설 → 주소 기준 한도 꺼짐).
 * 주소를 모르면(null — preload 없음, 형식 오류) 주소 기준 한도만 꺼진다(로그인을 막지 않는다). 사번·이메일(식별자) 한도가 주 장치다.
 */
/** scripts/peer-addr-preload.cjs와 같은 값(tests/peer-addr.test.ts가 대조). */
export const PEER_ADDR_HEADER = 'x-wbs-peer-addr'
export const PEER_ADDR_HOOK_MARK = Symbol.for('wbs.peerAddrHook')

import { cachedCidrList, canonicalIp } from './cidr'
import { isPublicIp } from './ip-class'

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

/**
 * IP 문자열 검증·정규화 = src/lib/cidr.ts canonicalIp 그대로(4차 결정 a — 정규화 함수는 하나).
 * IPv4-mapped → IPv4, IPv6 → 소문자 압축 표기, `08.8.8.8`·`1.2.3.256` 같은 값은 null.
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  return canonicalIp(raw)
}

/**
 * 판정 방식(로그·관측용). 429·혼잡 로그와 운영 관측 절차(docs/tanzu-deploy.md)에 그대로 찍힌다.
 *  socket-public / socket-private : 소켓 주소(preload)가 공인 / 사설·클러스터 대역
 *  socket-unknown                 : preload 없음·주소 형식 오류 → IP 모름
 *  trusted-proxy-xff              : 소켓 상대가 TRUSTED_PROXY_CIDRS → 전달 헤더(XFF 오른쪽 값, 없으면 X-Real-IP)의 사용자 주소
 *  trusted-proxy-noheader         : 소켓 상대가 신뢰 프록시인데 전달 헤더(XFF·X-Real-IP)가 **없음** → **프록시 주소 자체로 판정**
 *                                   (프록시 주소는 사설이므로 주소 기준 한도가 꺼진다 — src/lib/ip-class.ts)
 *  trusted-proxy-badheader        : 신뢰 프록시가 전달 헤더를 보냈는데 값을 **해석할 수 없음**(`08.8.8.8`, `1.2.3.256`, 쓰레기 값 등)
 *                                   → 프록시 주소를 키로 쓰고 **주소 기준 한도를 면제하지 않는다**(ipLimits 강제 on — 4차 결정 a).
 *                                   해석 불가 값으로 면제를 얻는 우회를 막는다. 덮어쓰는 tls-edge라면 일어나지 않는 경로라 정상 사용자 영향 없음.
 *  proxy-xff / proxy-noheader     : TRUST_PROXY=1 모드(모든 요청의 XFF)
 */
export type IpSource =
  | 'socket-public'
  | 'socket-private'
  | 'socket-unknown'
  | 'trusted-proxy-xff'
  | 'trusted-proxy-noheader'
  | 'trusted-proxy-badheader'
  | 'proxy-xff'
  | 'proxy-noheader'
export interface ClientIpInfo {
  /** canonicalIp로 정규화한 주소(버킷 키·게이트 키·로그에 그대로 쓰임). 모르면 null. */
  ip: string | null
  source: IpSource
  /** 주소 기준 한도(IP 버킷·게이트 IP당 자리·전역 차단)를 켤지. 공인 주소면 true, trusted-proxy-badheader는 사설 프록시 주소라도 true. */
  ipLimits: boolean
}

const info = (ip: string | null, source: IpSource, forceLimits = false): ClientIpInfo => ({ ip, source, ipLimits: ip !== null && (forceLimits || isPublicIp(ip)) })

export function resolveClientInfo(headers: HeaderLike, env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): ClientIpInfo {
  if (ipSourceMode(env) === 'proxy') {
    const hops = Math.max(1, parseInt(env.TRUST_PROXY_HOPS ?? '1', 10) || 1)
    const xff = headers.get('x-forwarded-for')
    const parts = xff ? xff.split(',').map((p) => p.trim()) : []
    const picked = parts.length >= hops ? parts[parts.length - hops] : ''
    const ip = normalizeIp(picked)
    return info(ip, ip ? 'proxy-xff' : 'proxy-noheader')
  }
  // socket: 클라이언트 헤더(XFF 등)는 보지 않는다. preload가 덮어쓴 전용 헤더만, 그것도 preload가 설치된 프로세스에서만.
  if (!hookInstalled) return info(null, 'socket-unknown')
  const peer = normalizeIp(headers.get(PEER_ADDR_HEADER))
  if (!peer) return info(null, 'socket-unknown')
  if (!isTrustedProxy(peer, env)) return info(peer, isPublicIp(peer) ? 'socket-public' : 'socket-private')
  // 소켓 상대가 신뢰 프록시(tls-edge): 그 프록시가 덮어쓴 사용자 주소. 없거나 이상하면 **프록시 주소로 판정**한다
  // (프록시 주소는 사설 → 주소 기준 한도 꺼짐. 공인 사용자 주소가 있을 때만 IP 버킷·IP당 자리·전역 차단이 다시 켜진다).
  // 해석할 수 없는 값을 보냈으면(badheader) 프록시 주소를 키로 쓰되 주소 기준 한도를 면제하지 않는다.
  const right = headers.get('x-forwarded-for')?.split(',').map((p) => p.trim()).filter(Boolean).pop()
  const realIp = headers.get('x-real-ip')?.trim() || undefined
  const fwd = normalizeIp(right) ?? normalizeIp(realIp)
  if (fwd) return info(fwd, 'trusted-proxy-xff')
  if (right || realIp) return info(peer, 'trusted-proxy-badheader', true)
  return info(peer, 'trusted-proxy-noheader')
}

export function getClientIp(headers: HeaderLike, env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  return resolveClientInfo(headers, env, hookInstalled).ip
}

/** production인데 IP 판정 수단(preload·TRUST_PROXY)이 없는가 — 이때는 주소를 모르는 것으로 보고 주소 기준 한도(IP 버킷·IP당 자리·전역 차단) 없이 동작한다(경고만, 결정 B). */
export function ipSourceMissing(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): boolean {
  return env.NODE_ENV === 'production' && env.TRUST_PROXY !== '1' && !hookInstalled
}

/** 무인증 인증 경로(로그인·OTP)용 접속자 주소와 판정 방식. 주소가 공인이 아니거나 모르면 주소 기준 한도가 꺼진다(로그인은 막지 않는다). */
export function resolveClientIp(headers: HeaderLike, env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): ClientIpInfo {
  return resolveClientInfo(headers, env, hookInstalled)
}

/** production 기동 시 IP 판정 방식 경고(정상이면 null). instrumentation.ts가 사용. */
export function trustProxyWarning(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  const out: string[] = []
  if (ipSourceMissing(env, hookInstalled)) {
    out.push('[security] 소켓 주소 preload(peer-addr-preload.cjs)가 로드되지 않았고 TRUST_PROXY도 설정되지 않아 클라이언트 IP를 판정할 수 없습니다 — 주소 기준 한도(IP 버킷·IP당 자리·전역 차단) 없이 동작합니다(사번·이메일 한도와 동시 실행 게이트는 그대로). 컨테이너 엔트리포인트(docker-entrypoint.sh)로 기동하세요.')
  }
  const t = cachedTrusted(env[TRUSTED_PROXY_CIDRS_ENV])
  if (t.invalid.length) out.push(`[security] ${TRUSTED_PROXY_CIDRS_ENV}에서 무시한 값: ${t.invalid.join(', ')}(형식 오류 또는 너무 넓은 대역)`)
  const wide = t.valid.filter((v) => !v.endsWith('/32') && !v.endsWith('/128'))
  if (wide.length) out.push(`[security] ${TRUSTED_PROXY_CIDRS_ENV}에는 tls-edge 주소 하나씩(/32, IPv6 /128)만 넣으세요 — 대역 값: ${wide.join(', ')}`)
  if (env.TRUST_PROXY === '1' && t.valid.length) out.push(`[security] TRUST_PROXY=1이면 ${TRUSTED_PROXY_CIDRS_ENV}는 쓰이지 않습니다(모든 요청의 XFF를 믿음). 직접 게시 배치라면 TRUST_PROXY를 끄세요.`)
  return out.length ? out.join('\n') : null
}

/** production에서 IP 판정 방식이 정상일 때의 기동 안내(경고 아님). 없으면 null. */
export function ipSourceNotice(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  if (env.NODE_ENV !== 'production') return null
  if (env.TRUST_PROXY === '1') return `[auth] 클라이언트 IP = x-forwarded-for 오른쪽에서 ${Math.max(1, parseInt(env.TRUST_PROXY_HOPS ?? '1', 10) || 1)}번째(TRUST_PROXY=1)`
  if (!hookInstalled) return null
  const t = cachedTrusted(env[TRUSTED_PROXY_CIDRS_ENV])
  if (t.valid.length) return `[auth] 클라이언트 IP = 소켓 원격 주소(peer-addr preload). 소켓 상대가 신뢰 프록시(${t.valid.join(', ')})일 때만 X-Forwarded-For/X-Real-IP 사용(헤더 없으면 프록시 주소). 주소 기준 한도는 공인 주소에만`
  return '[auth] 클라이언트 IP = 소켓 원격 주소(peer-addr preload) — 전달 헤더(x-forwarded-for 등)는 무시(TRUSTED_PROXY_CIDRS 비어 있음). 주소 기준 한도는 공인 주소에만'
}
