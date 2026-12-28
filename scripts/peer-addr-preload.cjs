'use strict'
/* eslint-disable @typescript-eslint/no-require-imports -- node --require로 로드되는 CommonJS preload(번들 밖) */
/**
 * 소켓 원격 주소 전달 preload (`node --require ./peer-addr-preload.cjs server.js`).
 * 근거(원본): work-library bf38b8d scripts/peer-addr-preload.cjs — 이름만 wl → wbs로 바꿈(헤더·표식·감싼 표시).
 *
 * 왜 필요한가: Next 16 route handler는 소켓 주소를 노출하지 않는다. Next는 x-forwarded-for가 **없을 때만** 소켓 주소로 채우고
 * (`req.headers['x-forwarded-for'] ??= socket.remoteAddress`, next/dist/server/base-server.js), 클라이언트가 보낸 값은 그대로 둔다.
 * 그래서 프록시 없이 직접 노출된 배치(Docker 게시 포트)에서는 XFF로 IP를 판정할 수 없다(요청마다 바꿔 한도 우회).
 *
 * 이 파일은 Next가 요청을 보기 전에(http.Server 'request' 이벤트 단계) 전용 내부 헤더 PEER_ADDR_HEADER를
 * **항상** 소켓 원격 주소로 덮어쓴다(클라이언트가 같은 이름의 헤더를 보내도 지워진다). 그리고 프로세스 표식(HOOK_MARK)을 세운다.
 * src/lib/client-ip.ts는 표식이 있을 때만 이 헤더를 믿는다 — preload 없이 뜬 프로세스(next dev·next start·command 덮어쓰기)에서는
 * 클라이언트가 이 헤더를 직접 넣어 위조할 수 있으므로 무시한다(IP를 모르는 것으로 보고 IP 단위 한도만 건너뛴다 — 2026-12-28 결정 B).
 *
 * 상수는 src/lib/client-ip.ts와 같아야 한다(tests/peer-addr.test.ts가 대조).
 */
const PEER_ADDR_HEADER = 'x-wbs-peer-addr'
const HOOK_MARK = Symbol.for('wbs.peerAddrHook')

/** `::ffff:1.2.3.4`(IPv4-mapped) → `1.2.3.4`. 그 밖에는 소문자로. 없으면 ''. */
function normalizePeerAddr(addr) {
  if (typeof addr !== 'string') return ''
  const a = addr.trim().toLowerCase()
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a)
  return m ? m[1] : a
}

function stampPeerAddr(req) {
  if (!req || !req.headers) return
  const addr = normalizePeerAddr(req.socket && req.socket.remoteAddress)
  if (addr) req.headers[PEER_ADDR_HEADER] = addr
  else delete req.headers[PEER_ADDR_HEADER]
}

/** http.Server의 'request'(및 'checkContinue'/'checkExpectation') 이벤트 직전에 헤더를 덮어쓰도록 emit을 감싼다. 두 번 불러도 한 번만. */
function installPeerAddrHook(http, target) {
  const g = target || globalThis
  const proto = http.Server.prototype
  if (proto.__wbsPeerAddrWrapped) {
    g[HOOK_MARK] = true
    return
  }
  const orig = proto.emit
  proto.emit = function emit(event, req) {
    if (event === 'request' || event === 'checkContinue' || event === 'checkExpectation') stampPeerAddr(req)
    return orig.apply(this, arguments)
  }
  Object.defineProperty(proto, '__wbsPeerAddrWrapped', { value: true })
  g[HOOK_MARK] = true
}

module.exports = { PEER_ADDR_HEADER, HOOK_MARK, normalizePeerAddr, stampPeerAddr, installPeerAddrHook }

// 로드되면 바로 설치(멱등). 테스트에서 require해도 같은 일만 한다.
installPeerAddrHook(require('http'))
