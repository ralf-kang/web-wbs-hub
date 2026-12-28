// 근거(원본): work-library bf38b8d src/lib/client-ip.ts — 이식. 차이: 헤더·표식 이름 wl → wbs, SMTP 경고 함수 제외(이 서비스는 SMTP 없음).
/**
 * 클라이언트 IP 결정(순수 함수). 판정 모드는 ipSourceMode() 하나로 정한다.
 *
 *  - 'proxy'  (TRUST_PROXY=1): 앞단 프록시/LB가 x-forwarded-for를 덧붙여 준다고 믿는다. XFF는 클라이언트가 앞에 값을 덧붙여 위조할 수 있으므로
 *    **가장 오른쪽 값**(= 신뢰하는 프록시가 직접 본 주소)을 쓴다. 프록시가 N단이면 TRUST_PROXY_HOPS=N → 오른쪽에서 N번째.
 *  - 'socket' (그 밖 전부 — 직접 노출 배치의 기본): **x-forwarded-for 등 클라이언트가 보낸 헤더는 무시**하고 소켓 원격 주소를 쓴다.
 *    Linux Docker 게시 포트는 출발지 IP를 보존한다. Kubernetes NodePort(externalTrafficPolicy: Cluster)는 SNAT로 노드 주소가 될 수 있다
 *    — 배치 확인 필요(docs/login-throttle-ops.md §배치).
 *    Next 16 route handler는 소켓 주소를 노출하지 않고, Next 자신은 XFF가 없을 때만 소켓 주소로 채우므로(클라이언트 값이 이김) XFF로는 알 수 없다.
 *    그래서 scripts/peer-addr-preload.cjs(컨테이너 엔트리포인트가 NODE_OPTIONS=--require로 로드)가 Next보다 먼저 전용 헤더 PEER_ADDR_HEADER를
 *    소켓 주소로 **항상 덮어쓰고** 프로세스 표식 PEER_ADDR_HOOK_MARK를 세운다. 표식이 없으면(preload 없이 뜬 프로세스) 그 헤더는 클라이언트가
 *    위조할 수 있으므로 믿지 않는다 — 개발(next dev)에서는 null(IP 버킷 건너뜀), **운영에서는 로그인·인증번호 경로를 503으로 막는다**(resolveClientIp, fail closed).
 * null이면 호출측은 IP별 버킷을 건너뛴다.
 *
 * 특수 주소 면제 없음(의도): 헤어핀 NAT로 들어온 요청은 공유기의 사설 주소로, 호스트 자신의 요청은 Docker 브리지 게이트웨이(브리지마다 다름)로 보인다.
 * 공유기 주소를 사내망으로 면제하면 같은 경로로 들어오는 인터넷 트래픽까지 면제되고, 게이트웨이 주소는 같은 호스트의 아무 컨테이너나 쓸 수 있으므로
 * **일반 IP와 똑같이 센다**(그 주소를 공유하는 사용자는 버킷 하나를 나눠 쓴다).
 */
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const IPV6 = /^[0-9a-f:]+$/i

/** scripts/peer-addr-preload.cjs와 같은 값(tests/peer-addr.test.ts가 대조). */
export const PEER_ADDR_HEADER = 'x-wbs-peer-addr'
export const PEER_ADDR_HOOK_MARK = Symbol.for('wbs.peerAddrHook')

type Env = Record<string, string | undefined>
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
  return normalizeIp(headers.get(PEER_ADDR_HEADER))
}

/**
 * production에서 IP를 판정할 수 없는 설정이면 true — TRUST_PROXY=1도 아니고 소켓 주소 preload도 없음.
 * 이때 IP별 한도가 조용히 꺼지는(fail open) 대신 무인증 인증 경로를 503으로 막는다(3508·vistor-report와 같은 원칙).
 */
export function ipSourceMissing(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): boolean {
  return env.NODE_ENV === 'production' && env.TRUST_PROXY !== '1' && !hookInstalled
}

export const CLIENT_IP_UNAVAILABLE_MESSAGE = '서버 설정 오류로 지금은 로그인할 수 없습니다. 관리자에게 문의해 주세요.'

/** 무인증 인증 경로(로그인·OTP·인증번호)용: 판정 불가 설정이면 {ok:false}(호출측 503), 아니면 IP(모르면 null). */
export function resolveClientIp(
  headers: HeaderLike,
  env: Env = process.env,
  hookInstalled: boolean = peerAddrHookInstalled(),
): { ok: true; ip: string | null } | { ok: false } {
  if (ipSourceMissing(env, hookInstalled)) return { ok: false }
  return { ok: true, ip: getClientIp(headers, env, hookInstalled) }
}

/** production 기동 시 IP 판정 방식 경고(정상이면 null). instrumentation.ts가 사용. */
export function trustProxyWarning(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  if (ipSourceMissing(env, hookInstalled)) {
    return '[security] 소켓 주소 preload(peer-addr-preload.cjs)가 로드되지 않았고 TRUST_PROXY도 설정되지 않아 클라이언트 IP를 판정할 수 없습니다 — IP별 한도 없이 열지 않도록 로그인·인증번호 경로가 503으로 거부됩니다. 컨테이너 엔트리포인트(docker-entrypoint.sh)로 기동하거나 node --require ./peer-addr-preload.cjs server.js 로 기동하세요. 앞단 프록시/LB가 x-forwarded-for를 넣어 준다면 TRUST_PROXY=1(+필요 시 TRUST_PROXY_HOPS)을 설정하세요.'
  }
  return null
}

/** production에서 IP 판정 방식이 정상일 때의 기동 안내(경고 아님). 없으면 null. */
export function ipSourceNotice(env: Env = process.env, hookInstalled: boolean = peerAddrHookInstalled()): string | null {
  if (env.NODE_ENV !== 'production') return null
  if (env.TRUST_PROXY === '1') return `[auth] 클라이언트 IP = x-forwarded-for 오른쪽에서 ${Math.max(1, parseInt(env.TRUST_PROXY_HOPS ?? '1', 10) || 1)}번째(TRUST_PROXY=1)`
  if (hookInstalled) return '[auth] 클라이언트 IP = 소켓 원격 주소(peer-addr preload) — x-forwarded-for는 무시, IP별 발송·검증·로그인 한도 적용'
  return null
}
