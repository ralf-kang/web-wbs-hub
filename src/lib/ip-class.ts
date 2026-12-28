/**
 * 접속자 주소 분류 — 공인(public)인가(2026-12-28 3차 총괄 결정, 조달 평가 서비스와 같은 기준. 이 저장소 고유, 원본에 없음).
 *
 * 원칙: **기본 설정만으로 안전해야 한다**(운영자가 값을 넣어야 안전해지는 구조 금지).
 *  - 판정된 접속자 주소가 사설·클러스터·루프백·링크로컬·CGNAT 대역이거나 **주소를 모르면**(null·형식 오류) 공인이 아니다.
 *    그 요청에는 IP 버킷(`login-fail:*:ip:*`)과 게이트 IP당 자리를 적용하지 않고, 전역 실패 차단(5분 100회)은 **관찰용으로만** 센다
 *    (카운트는 쌓되 거부 판정에 쓰지 않음 — src/lib/login-throttle.ts attemptLogin).
 *    이유: Tanzu NodePort(externalTrafficPolicy: Cluster)의 SNAT·tls-edge 경유 요청은 모든 사용자가 노드·프록시 주소 몇 개로 보인다.
 *    그 주소에 IP·전역 차단을 걸면 한 사람이 틀린 비밀번호 30회(또는 101회)로 전사 로그인을 막을 수 있다.
 *  - 식별자(사번·이메일) 한도와 전역 동시 실행 게이트(DB 2·업스트림 8·대기열)는 주소와 무관하게 그대로다 — 대입 방어의 주 장치.
 *  - 공인 주소는 기존 값 그대로(IP 10분 30회, 전역 5분 100회, IP당 게이트 4자리).
 * 대역(IPv4-mapped IPv6 표기는 src/lib/cidr.ts canonicalIp로 IPv4로 바꿔 같은 판정):
 *   IPv4: 10/8, 172.16/12, 192.168/16(RFC1918), 127/8, 169.254/16, 100.64/10(CGNAT), 0/8(미지정)
 *   IPv6: ::1/128, ::/128(미지정), fc00::/7(ULA), fe80::/10(링크로컬)
 * 특권 없음: 이 분류는 한도 적용 여부에만 쓴다. 인가·관리자 판단에 쓰면 안 된다.
 */
import { BlockList, isIPv4 } from 'node:net'
import { canonicalIp } from './cidr'

const NON_PUBLIC = new BlockList()
for (const [a, p] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10], ['0.0.0.0', 8]] as const) {
  NON_PUBLIC.addSubnet(a, p, 'ipv4')
}
for (const [a, p] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]] as const) NON_PUBLIC.addSubnet(a, p, 'ipv6')

/** 문서·시험용 대역 목록(위 BlockList와 같은 값). */
export const NON_PUBLIC_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '::1/128', '::/128', 'fc00::/7', 'fe80::/10'] as const

/** 공인 주소인가. null·형식 오류·위 대역(IPv4-mapped 표기 포함)이면 false. */
export function isPublicIp(ip: string | null | undefined): boolean {
  const c = canonicalIp(ip)
  if (!c) return false
  return !NON_PUBLIC.check(c, isIPv4(c) ? 'ipv4' : 'ipv6')
}
