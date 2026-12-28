/**
 * 쉼표 구분 CIDR 목록 파서(이 저장소 고유, 원본에 없음). 쓰는 곳: TRUSTED_PROXY_CIDRS(src/lib/client-ip.ts) — 소켓 상대가 이 주소(tls-edge)일 때만
 * X-Forwarded-For·X-Real-IP를 믿는다. 운영 안내는 /32(IPv6 /128)만(docs/tanzu-deploy.md). canonicalIp는 src/lib/ip-class.ts도 쓴다.
 * 형식: IPv4·IPv6·IPv4-mapped IPv6(`::ffff:a.b.c.d/96+n` → IPv4 /n), 접두 생략 = 단일 주소.
 * 잘못된 값·너무 넓은 접두(IPv4 /8 미만, IPv6 /32 미만, ::ffff:0:0/96 전체를 덮는 IPv6 — 예: 0.0.0.0/0, ::/32)는 무시하고 invalid로 돌려준다(기동 로그 경고용).
 */
import { BlockList, isIPv4, isIPv6 } from 'node:net'

export const MIN_PREFIX_V4 = 8
export const MIN_PREFIX_V6 = 32

export interface CidrList {
  /** 받아들인 항목(정규화: `주소/접두`) */
  valid: string[]
  /** 무시한 항목(원문) */
  invalid: string[]
  contains(ip: string | null | undefined): boolean
}

/**
 * IPv6 문자열 → 16바이트(isIPv6 통과한 값만). `::` 생략·끝의 점 표기 IPv4(`::ffff:1.2.3.4`, `0:0:0:0:0:ffff:1.2.3.4`) 지원.
 * 존 ID(`%eth0`)는 받지 않는다(isIPv6가 거부하지 않는 경우를 대비해 null).
 */
function ipv6Bytes(addr: string): number[] | null {
  if (!isIPv6(addr) || addr.includes('%')) return null
  let a = addr.toLowerCase()
  // 끝의 점 표기 IPv4는 16진 그룹 2개로 바꿔 같은 규칙으로 읽는다(1.2.3.4 → 102:304).
  const dot = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a)
  if (dot) {
    if (!isIPv4(dot[1])) return null
    const o = dot[1].split('.').map(Number)
    a = a.slice(0, a.length - dot[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`
  }
  const [head, rest] = a.includes('::') ? a.split('::') : [a, null]
  const hg = head ? head.split(':') : []
  const rg = rest === null ? [] : rest ? rest.split(':') : []
  const fill = rest === null ? 0 : 8 - hg.length - rg.length
  if (fill < 0 || (rest === null && hg.length !== 8)) return null
  const groups = [...hg, ...Array(fill).fill('0'), ...rg]
  if (groups.length !== 8) return null
  const bytes: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    const v = parseInt(g, 16)
    bytes.push(v >> 8, v & 0xff)
  }
  return bytes
}

/** `::ffff:0:0/96`(IPv4-mapped) 접두 12바이트 */
const MAPPED_PREFIX = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]

/** bytes의 앞 bits 비트가 ref의 앞 bits 비트와 같은가 */
function samePrefix(bytes: number[], ref: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3
    const mask = 0x80 >> (i & 7)
    if ((bytes[byte] & mask) !== ((ref[byte] ?? 0) & mask)) return false
  }
  return true
}

/** IPv6 주소가 IPv4-mapped(`::ffff:a.b.c.d`, 16진 그룹 표기 포함)면 IPv4 문자열, 아니면 null. */
function mappedToV4(bytes: number[]): string | null {
  return samePrefix(bytes, MAPPED_PREFIX, 96) ? bytes.slice(12).join('.') : null
}

/**
 * 쉼표 구분 CIDR 목록. 넓은 대역 차단은 IPv6 표기 우회까지 막는다(2026-12-28 2차 리뷰):
 *  - IPv6 항목이 IPv4-mapped 범위 `::ffff:0:0/96` 전체를 덮으면(prefix ≤ 96이고 그 범위를 포함 — 예: `::/32`, `::ffff:0:0/96`) 무효.
 *    Node BlockList는 IPv4 주소를 IPv4-mapped IPv6 규칙에도 맞춰 보므로 그런 항목은 사실상 0.0.0.0/0이 된다.
 *  - IPv4-mapped 범위 안의 항목(prefix ≥ 96)은 표기와 무관하게(`::ffff:a.b.c.d`, `::ffff:0a00:0`, `0:0:0:0:0:ffff:…`) IPv4로 바꾸고
 *    prefix에서 96을 뺀 뒤 IPv4 규칙(/8 이상)을 적용한다. 예: `::ffff:0a00:0/104` → `10.0.0.0/8`(허용).
 */
export function parseCidrList(raw: string | undefined): CidrList {
  const list = new BlockList()
  const valid: string[] = []
  const invalid: string[] = []
  for (const part of (raw ?? '').split(',')) {
    const item = part.trim()
    if (!item) continue
    const slash = item.indexOf('/')
    const addr = slash >= 0 ? item.slice(0, slash).trim() : item
    const prefixText = slash >= 0 ? item.slice(slash + 1).trim() : null
    if (prefixText !== null && !/^\d{1,3}$/.test(prefixText)) {
      invalid.push(item)
      continue
    }
    const prefix = prefixText === null ? null : Number(prefixText)
    let v4: { addr: string; prefix: number } | null = null
    if (isIPv4(addr)) {
      v4 = { addr, prefix: prefix ?? 32 }
    } else {
      const bytes = ipv6Bytes(addr)
      const p = prefix ?? 128
      if (!bytes || p > 128) {
        invalid.push(item)
        continue
      }
      // IPv4-mapped 범위 전체를 덮는 넓은 IPv6 항목 → 무효(모든 IPv4를 덮음)
      if (p <= 96 && samePrefix(MAPPED_PREFIX, bytes, p)) {
        invalid.push(item)
        continue
      }
      const mapped = p >= 96 ? mappedToV4(bytes) : null
      if (mapped) {
        v4 = { addr: mapped, prefix: p - 96 }
      } else {
        if (p < MIN_PREFIX_V6) {
          invalid.push(item)
          continue
        }
        const norm = addr.toLowerCase()
        list.addSubnet(norm, p, 'ipv6')
        valid.push(`${norm}/${p}`)
        continue
      }
    }
    if (v4.prefix > 32 || v4.prefix < MIN_PREFIX_V4) {
      invalid.push(item)
      continue
    }
    list.addSubnet(v4.addr, v4.prefix, 'ipv4')
    valid.push(`${v4.addr}/${v4.prefix}`)
  }
  return {
    valid,
    invalid,
    contains(ip) {
      if (!ip || valid.length === 0) return false
      const a = ip.trim()
      if (isIPv4(a)) return list.check(a, 'ipv4')
      const bytes = ipv6Bytes(a)
      if (!bytes) return false
      const mapped = mappedToV4(bytes)
      return mapped ? list.check(mapped, 'ipv4') : list.check(a.toLowerCase(), 'ipv6')
    },
  }
}

/** env 값별 파싱 결과 캐시(같은 문자열이면 재파싱하지 않음). */
export function cachedCidrList(): (raw: string | undefined) => CidrList {
  let cache: { raw: string | undefined; parsed: CidrList } | null = null
  return (raw) => {
    if (!cache || cache.raw !== raw) cache = { raw, parsed: parseCidrList(raw) }
    return cache.parsed
  }
}

/** 16바이트 → RFC 5952 표기(소문자, 각 그룹 앞자리 0 제거, 가장 긴 0 그룹 연속(2개 이상, 같으면 앞쪽)을 `::`로). */
function formatIpv6(bytes: number[]): string {
  const g: number[] = []
  for (let i = 0; i < 16; i += 2) g.push((bytes[i] << 8) | bytes[i + 1])
  let bestAt = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++
      continue
    }
    let j = i
    while (j < 8 && g[j] === 0) j++
    if (j - i > bestLen) {
      bestAt = i
      bestLen = j - i
    }
    i = j
  }
  const hex = g.map((v) => v.toString(16))
  if (bestLen < 2) return hex.join(':')
  return `${hex.slice(0, bestAt).join(':')}::${hex.slice(bestAt + bestLen).join(':')}`
}

/**
 * 주소 정규화 — **이 저장소의 유일한 IP 정규화 함수**(2026-12-28 4차 결정 a). 접속자 주소 판정(client-ip normalizeIp)·공인 판정(ip-class)·
 * IP 버킷 키·게이트 키·429 로그가 모두 이 결과를 쓴다 → 같은 주소의 표기 변형이 서로 다른 키가 되지 않는다.
 *  - IPv4: Node `isIPv4` 기준(점 4개·각 0~255·앞자리 0 금지 — `08.8.8.8`, `1.2.3.256`은 null). 통과하면 그대로.
 *  - IPv4-mapped IPv6(`::ffff:8.8.8.8`, `::ffff:0808:0808`, `0:0:0:0:0:ffff:808:808` 등) → IPv4(`8.8.8.8`).
 *  - 그 밖 IPv6 → RFC 5952 소문자 압축 표기(`2001:DB8:0:0:0:0:0:1` → `2001:db8::1`). 존 ID(`%eth0`)는 null.
 *  - IP가 아니면(빈 값·45자 초과 포함) null.
 */
export function canonicalIp(ip: string | null | undefined): string | null {
  if (!ip) return null
  const a = ip.trim()
  if (!a || a.length > 45) return null
  if (isIPv4(a)) return a
  const bytes = ipv6Bytes(a)
  if (!bytes) return null
  return mappedToV4(bytes) ?? formatIpv6(bytes)
}
