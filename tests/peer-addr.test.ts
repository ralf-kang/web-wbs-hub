/**
 * 직접 노출 배치의 IP 판정: 소켓 원격 주소 preload + getClientIp.
 * 근거(원본 시험): work-library bf38b8d tests/peer-addr.test.ts → node:test. 차이: 이름 wbs, 엔트리포인트 구조(검사 블록이 db push 앞).
 *  - XFF·전용 헤더를 위조해도 IP가 바뀌지 않는다(실제 http 서버로 확인).
 *  - preload가 없는 프로세스에서는 전용 헤더를 믿지 않는다(null) → IP 단위 한도만 건너뜀(결정 B: 503 fail closed 제거).
 *  - 전달 헤더(XFF·X-Real-IP)는 소켓 상대가 TRUSTED_PROXY_CIDRS(tls-edge)일 때만 믿는다(결정 B).
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import {
  PEER_ADDR_HEADER,
  PEER_ADDR_HOOK_MARK,
  getClientIp,
  ipSourceMissing,
  ipSourceMode,
  ipSourceNotice,
  isTrustedProxy,
  normalizeIp,
  peerAddrHookInstalled,
  resolveClientIp,
  trustProxyWarning,
} from '../src/lib/client-ip'
import { canonicalIp } from '../src/lib/cidr'

const root = path.resolve(__dirname, '..', '..')
const PRELOAD = path.join(root, 'scripts/peer-addr-preload.cjs')
// require하면 이 프로세스의 http.Server에 훅이 설치된다(멱등) — 운영에서 node --require로 로드되는 것과 같은 코드.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const preload = require(PRELOAD) as {
  PEER_ADDR_HEADER: string
  HOOK_MARK: symbol
  normalizePeerAddr: (a: unknown) => string
  stampPeerAddr: (req: { headers: Record<string, unknown>; socket?: { remoteAddress?: string } }) => void
}

const PROD = { NODE_ENV: 'production' }
const PROXY = { NODE_ENV: 'production', TRUST_PROXY: '1' }
const h = (o: Record<string, string>) => new Headers(o)
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n')

describe('preload ↔ client-ip 상수 일치', () => {
  it('헤더 이름·표식이 같다(wbs 전용 이름)', () => {
    assert.equal(preload.PEER_ADDR_HEADER, PEER_ADDR_HEADER)
    assert.equal(preload.HOOK_MARK, PEER_ADDR_HOOK_MARK)
    assert.equal(PEER_ADDR_HEADER, 'x-wbs-peer-addr')
    assert.equal(PEER_ADDR_HOOK_MARK, Symbol.for('wbs.peerAddrHook'))
    assert.equal(peerAddrHookInstalled(), true) // require로 설치됨
    assert.equal(peerAddrHookInstalled({}), false)
  })
})

describe('getClientIp — 모드 판정', () => {
  it('TRUST_PROXY=1이면 proxy, 그 밖은 socket', () => {
    assert.equal(ipSourceMode(PROXY), 'proxy')
    assert.equal(ipSourceMode(PROD), 'socket')
    assert.equal(ipSourceMode({}), 'socket')
  })
  it('socket: X-Forwarded-For는 무시하고 소켓 주소(전용 헤더)만 쓴다', () => {
    assert.equal(getClientIp(h({ 'x-forwarded-for': '1.2.3.4', [PEER_ADDR_HEADER]: '118.10.20.30' }), PROD, true), '118.10.20.30')
    assert.equal(getClientIp(h({ 'x-forwarded-for': '1.2.3.4' }), PROD, true), null)
  })
  it('socket: preload가 없는 프로세스에서는 전용 헤더도 믿지 않는다 → null', () => {
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '9.9.9.9', 'x-forwarded-for': '1.2.3.4' }), PROD, false), null)
  })
  it('proxy: XFF 오른쪽 값(HOPS), 전용 헤더는 보지 않는다', () => {
    assert.equal(getClientIp(h({ 'x-forwarded-for': 'evil, 10.0.0.5', [PEER_ADDR_HEADER]: '9.9.9.9' }), PROXY, true), '10.0.0.5')
    assert.equal(getClientIp(h({ 'x-forwarded-for': '1.1.1.1, 10.0.0.5, 172.18.0.2' }), { ...PROXY, TRUST_PROXY_HOPS: '2' }, true), '10.0.0.5')
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '9.9.9.9' }), PROXY, true), null)
  })
  it('정규화는 하나(4차 결정 a): normalizeIp = canonicalIp — 표기 변형은 같은 값으로, 잘못된 IPv4는 null', () => {
    for (const v of ['8.8.8.8', '::ffff:8.8.8.8', '::FFFF:8.8.8.8', '::ffff:0808:0808', '::ffff:808:808', '0:0:0:0:0:ffff:808:808', '0000:0000:0000:0000:0000:ffff:0808:0808', ' 8.8.8.8 ']) {
      assert.equal(normalizeIp(v), '8.8.8.8', v)
      assert.equal(canonicalIp(v), '8.8.8.8', v)
    }
    for (const v of ['2001:db8::1', '2001:DB8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8:0:0:0:0:0:1', '2001:DB8:0::0:1']) assert.equal(normalizeIp(v), '2001:db8::1', v)
    assert.equal(normalizeIp('2001:db8:0:0:1:0:0:1'), '2001:db8::1:0:0:1') // 가장 긴(같으면 앞쪽) 0 연속만 ::
    assert.equal(normalizeIp('2001:db8:1:1:1:1:0:1'), '2001:db8:1:1:1:1:0:1') // 0 하나는 :: 로 줄이지 않음(RFC 5952)
    assert.equal(normalizeIp('FE80::1'), 'fe80::1')
    for (const v of ['08.8.8.8', '1.2.3.256', '256.1.1.1', '1.2.3', '1.2.3.4.5', '010.0.0.1', '::ffff:08.8.8.8', '::ffff:1.2.3.256', 'fe80::1%eth0', '1::2::3', 'g::1', '', '   ', 'x'.repeat(60)]) {
      assert.equal(normalizeIp(v), null, v)
    }
    // client-ip에 자체 정규식·정규화가 남아 있지 않다
    assert.doesNotMatch(read('src/lib/client-ip.ts'), /const IPV4|const IPV6|::ffff:\(/)
  })
  it('IPv4-mapped IPv6 정규화·형식 검증', () => {
    assert.equal(normalizeIp('::ffff:118.10.20.30'), '118.10.20.30')
    assert.equal(normalizeIp('FE80::1'), 'fe80::1')
    assert.equal(normalizeIp('not-an-ip'), null)
    assert.equal(preload.normalizePeerAddr('::ffff:192.168.0.1'), '192.168.0.1')
    assert.equal(preload.normalizePeerAddr(undefined), '')
  })
  it('판정 방식(source): 사설 소켓은 socket-private(주소는 그대로), 공인은 socket-public, 모르면 socket-unknown', () => {
    for (const a of ['192.168.0.1', '172.25.0.1', '10.0.0.7', 'fd00::7']) assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: a }), PROD, true), { ip: a, source: 'socket-private', ipLimits: false })
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '118.10.20.30' }), PROD, true), { ip: '118.10.20.30', source: 'socket-public', ipLimits: true })
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: 'junk' }), PROD, true), { ip: null, source: 'socket-unknown', ipLimits: false })
    assert.deepEqual(resolveClientIp(h({ 'x-forwarded-for': '1.2.3.4' }), PROD, true), { ip: null, source: 'socket-unknown', ipLimits: false })
    // 대역 판정은 ip-class.ts 한 곳 — client-ip.ts에 대역 리터럴 없음
    assert.doesNotMatch(read('src/lib/client-ip.ts'), /192\.168|172\.(1[6-9]|2\d|3[01])\.|exempt/i)
  })
})

describe('신뢰할 프록시(TRUSTED_PROXY_CIDRS, 선택) — 소켓 상대가 tls-edge일 때만 전달 헤더', () => {
  const EDGE = { ...PROD, TRUSTED_PROXY_CIDRS: '10.42.7.9, ::ffff:10.42.8.0/120' }
  it('비어 있으면 전달 헤더를 전혀 쓰지 않는다(소켓 주소 그대로)', () => {
    assert.equal(isTrustedProxy('10.42.7.9', PROD), false)
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '198.51.100.7' }), PROD, true), '10.42.7.9')
  })
  it('소켓 상대가 목록 안: XFF 오른쪽 값 → 없으면 X-Real-IP(trusted-proxy-xff) → 헤더가 없으면 프록시 주소(noheader, 사설이라 한도 꺼짐), 해석할 수 없으면 프록시 주소로 한도 강제(badheader)', () => {
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-forwarded-for': '198.51.100.7' }), EDGE, true), { ip: '198.51.100.7', source: 'trusted-proxy-xff', ipLimits: true })
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '::ffff:10.42.8.20', 'x-forwarded-for': 'spoof, 198.51.100.9' }), EDGE, true), '198.51.100.9')
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-real-ip': '198.51.100.8' }), EDGE, true), '198.51.100.8')
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9' }), EDGE, true), { ip: '10.42.7.9', source: 'trusted-proxy-noheader', ipLimits: false })
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-forwarded-for': 'garbage' }), EDGE, true), { ip: '10.42.7.9', source: 'trusted-proxy-badheader', ipLimits: true })
    // 전달 헤더의 사용자 주소가 사설이면(사내 사용자) 그 주소도 주소 기준 한도 꺼짐 — 판정은 ip-class가 다시 한다
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-forwarded-for': '192.168.10.20' }), EDGE, true), { ip: '192.168.10.20', source: 'trusted-proxy-xff', ipLimits: false })
  })
  it('소켓 상대가 목록 밖(SNAT된 직접 요청이 노드 주소로 보여도): XFF·X-Real-IP 무시', () => {
    for (const peer of ['10.42.7.10', '10.244.0.1', '203.0.113.5']) {
      assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: peer, 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4' }), EDGE, true), peer)
    }
  })
  it('TRUSTED_PROXY_CIDRS를 IPv6 넓은 표기(::/32 등)로 두어도 XFF를 믿지 않는다(무효 처리, 2차 리뷰 재현값)', () => {
    for (const v of ['::/32', '::ffff:0:0/96', '0:0:0:0:0:ffff:0.0.0.0/96']) {
      const env = { ...PROD, TRUSTED_PROXY_CIDRS: v }
      assert.equal(isTrustedProxy('203.0.113.5', env), false, v)
      assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '203.0.113.5', 'x-forwarded-for': '1.2.3.4' }), env, true), '203.0.113.5', v)
      assert.match(trustProxyWarning(env, true) ?? '', /무시한 값/, v)
    }
  })
  it('preload가 없으면 소켓 상대를 알 수 없으므로 전달 헤더도 쓰지 않는다(null)', () => {
    assert.equal(getClientIp(h({ [PEER_ADDR_HEADER]: '10.42.7.9', 'x-forwarded-for': '198.51.100.7' }), EDGE, false), null)
  })
  it('내부 대역 설정 이름(LOGIN_IP_INTERNAL_' + 'CIDRS)은 없어졌다(3차 결정) — 코드·문서·매니페스트에 남지 않는다', () => {
    const files = ['src/lib/client-ip.ts', 'src/lib/login-throttle.ts', 'src/lib/login-gate.ts', 'src/lib/cidr.ts', 'src/lib/ip-class.ts', 'src/instrumentation.ts', 'k8s/app.yaml', '.env.example', 'README.md', 'CLAUDE.md', 'docs/tanzu-deploy.md', 'docs/login-throttle-ops.md']
    const name = new RegExp('LOGIN_IP_INTERNAL_' + 'CIDRS')
    for (const f of files) assert.doesNotMatch(read(f), name, f)
  })
  it('기동 경고: TRUSTED_PROXY_CIDRS에 /32·/128이 아닌 대역을 넣으면 경고', () => {
    assert.match(trustProxyWarning({ ...PROD, TRUSTED_PROXY_CIDRS: '10.42.7.0/24' }, true) ?? '', /\/32, IPv6 \/128\)만/)
    assert.equal(trustProxyWarning({ ...PROD, TRUSTED_PROXY_CIDRS: '10.42.7.9, fd00::9' }, true), null)
  })
  it('기동 로그: 신뢰 프록시 안내, 잘못된 값·TRUST_PROXY=1 동시 설정 경고', () => {
    assert.match(ipSourceNotice(EDGE, true) ?? '', /신뢰 프록시\(10\.42\.7\.9\/32, 10\.42\.8\.0\/24\)/)
    assert.match(trustProxyWarning({ ...PROD, TRUSTED_PROXY_CIDRS: '0.0.0.0/0' }, true) ?? '', /무시한 값: 0\.0\.0\.0\/0/)
    assert.match(trustProxyWarning({ ...PROXY, TRUSTED_PROXY_CIDRS: '10.42.7.9' }, true) ?? '', /TRUST_PROXY=1이면/)
  })
})

describe('IP를 모를 때: 막지 않고 IP 단위 한도만 건너뛴다(결정 B — 503 fail closed 제거)', () => {
  it('production + preload 없음 + TRUST_PROXY 없음 → IP null, 기동 경고(503 언급 없음)', () => {
    assert.equal(ipSourceMissing(PROD, false), true)
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '1.2.3.4' }), PROD, false), { ip: null, source: 'socket-unknown', ipLimits: false })
    const w = trustProxyWarning(PROD, false) ?? ''
    assert.match(w, /주소 기준 한도\(IP 버킷·IP당 자리·전역 차단\) 없이 동작/)
    assert.doesNotMatch(w, /503/)
    assert.equal(ipSourceNotice(PROD, false), null)
  })
  it('preload 있음·TRUST_PROXY=1·개발이면 경고 없음', () => {
    assert.equal(ipSourceMissing(PROD, true), false)
    assert.equal(ipSourceMissing(PROXY, false), false)
    assert.equal(trustProxyWarning(PROD, true), null)
    assert.deepEqual(resolveClientIp(h({}), { NODE_ENV: 'development' }, false), { ip: null, source: 'socket-unknown', ipLimits: false })
    assert.match(ipSourceNotice(PROD, true) ?? '', /소켓 원격 주소/)
  })
  it('무인증 로그인 처리 3개(사번·OTP·이메일)는 모두 resolveClientIp를 거치고, IP 때문에 503을 내지 않는다', () => {
    const s = read('src/lib/auth-handlers.ts')
    assert.match(s, /return resolveClientIp\(req\.headers,/)
    assert.equal((s.match(/const info = ipOf\(req, deps\)/g) ?? []).length, 3)
    assert.doesNotMatch(s, /getClientIp\(|CLIENT_IP_UNAVAILABLE/)
  })
})

describe('이미지·엔트리포인트·매니페스트', () => {
  it('Dockerfile이 preload를 복사, .dockerignore가 scripts를 빼지 않음, 엔트리포인트가 NODE_OPTIONS로 건다(없으면 경고만 — 결정 B)', () => {
    assert.match(read('Dockerfile'), /COPY scripts\/peer-addr-preload\.cjs \/app\/peer-addr-preload\.cjs/)
    assert.match(read('Dockerfile'), /ENTRYPOINT \["\/app\/docker-entrypoint\.sh"\]/)
    const di = read('.dockerignore').split('\n').map((l) => l.trim())
    assert.ok(!di.some((l) => l === 'scripts' || l === 'scripts/' || l === '*.cjs' || l === '**/*.cjs'), '.dockerignore가 preload를 빼면 안 된다')
    const ep = read('docker-entrypoint.sh')
    assert.match(ep, /export NODE_OPTIONS="--require \/app\/peer-addr-preload\.cjs\$\{NODE_OPTIONS:\+ \$NODE_OPTIONS\}"/)
    // 결정 B·E: preload·KTL 키 검사는 경고만(exit 없음). exit 1은 AUTH_SECRET 검사 하나뿐.
    const code = ep.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
    assert.equal((code.match(/exit 1/g) ?? []).length, 1)
    assert.match(code, /AUTH_SECRET 이 없거나 32바이트 미만[^\n]*\n\s*exit 1/)
    // 설정 검사 3개는 db push보다 앞(AUTH_SECRET이 틀린 파드는 스키마를 건드리지 않는다), preload 설치는 exec 직전
    const push = ep.indexOf('db push --skip-generate')
    for (const k of ['KTL_AUTH_AES_KEY 가 설정되지', 'AUTH_SECRET 이 없거나', 'peer-addr-preload.cjs 가 없고']) {
      assert.ok(ep.indexOf(k) > 0 && ep.indexOf(k) < push, k)
    }
    assert.ok(ep.indexOf('export NODE_OPTIONS') < ep.lastIndexOf('exec "$@"'))
    // 새 unique 열은 멱등 SQL로 먼저 만들고(db push의 데이터 손실 경고 회피), --accept-data-loss는 쓰지 않는다
    const pre = ep.indexOf('db execute --file prisma/pre-push.sql')
    assert.ok(pre > 0 && pre < push)
    assert.doesNotMatch(ep.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /accept-data-loss|force-reset/)
    const sql = read('prisma/pre-push.sql')
    assert.match(sql, /to_regclass\('public\."User"'\) IS NOT NULL/)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS "employeeNo" TEXT/)
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "User_employeeNo_key" ON "User"\("employeeNo"\)/)
  })
  it('엔트리포인트·이미지가 쓰는 파일이 .gitignore로 무시되지 않는다(깨끗한 checkout 빌드에서 빠지면 기동 실패)', (t) => {
    const files = ['prisma/pre-push.sql', 'prisma/schema.prisma', 'prisma/seed.ts', 'scripts/peer-addr-preload.cjs', 'docker-entrypoint.sh']
    for (const f of files) assert.ok(fs.existsSync(path.join(root, f)), f)
    // git check-ignore: 무시되면 경로를 출력하고 exit 0, 무시되지 않으면 출력 없이 exit 1, 그 밖(git 없음 등)은 128
    const r = spawnSync('git', ['check-ignore', '--no-index', ...files], { cwd: root, encoding: 'utf8' })
    if (r.error || r.status === 128) return t.skip(`git check-ignore 실행 불가: ${r.error?.message ?? r.stderr}`)
    assert.equal(r.stdout.trim(), '', `무시되는 파일: ${r.stdout}`)
    assert.equal(r.status, 1)
    // .dockerignore도 빼면 안 된다(빌드 컨텍스트에서 빠짐)
    const di = read('.dockerignore').split('\n').map((l) => l.trim())
    assert.ok(!di.some((l) => ['*.sql', '**/*.sql', 'prisma', 'prisma/'].includes(l)), '.dockerignore가 prisma SQL을 빼면 안 된다')
  })
  it('k8s 매니페스트: command/args 우회 없음, KTL 키 Secret 참조는 optional(결정 E), 그룹웨어 hostAliases(결정 A), TLS 검증 끄는 설정 없음, TRUST_PROXY 없음', () => {
    const app = read('k8s/app.yaml')
    assert.doesNotMatch(app, /^\s*(command|args):/m)
    const ktl = app.slice(app.indexOf('- name: KTL_AUTH_AES_KEY'), app.indexOf('- name: KTL_AUTH_BASE_URL'))
    assert.match(ktl, /key: KTL_AUTH_AES_KEY\s+optional: true/)
    assert.match(app, /hostAliases:\s+- ip: "203\.243\.174\.57"\s+hostnames:\s+- "mobile\.ktl\.re\.kr"/)
    assert.doesNotMatch(app, /NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized/)
    assert.doesNotMatch(app, /^\s*- name: TRUST_PROXY\b/m)
    assert.doesNotMatch(read('docker-compose.yml'), /^\s*(command|entrypoint):/m)
  })
})

describe('실제 http 서버: 클라이언트가 보낸 헤더로 IP를 바꿀 수 없다', () => {
  let server: http.Server
  let port = 0
  const seen: { peer: string | null; ip: string | null }[] = []
  before(async () => {
    server = http.createServer((req, res) => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
      seen.push({ peer: headers.get(PEER_ADDR_HEADER), ip: getClientIp(headers, PROD) })
      res.end('ok')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()))
  })

  it('XFF·전용 헤더를 위조해도 소켓 주소(127.0.0.1)로 판정된다', async () => {
    await (await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-forwarded-for': '1.2.3.4', [PEER_ADDR_HEADER]: '9.9.9.9' } })).text()
    await (await fetch(`http://127.0.0.1:${port}/`)).text()
    assert.deepEqual(seen, [
      { peer: '127.0.0.1', ip: '127.0.0.1' },
      { peer: '127.0.0.1', ip: '127.0.0.1' },
    ])
  })
  it('stampPeerAddr: 소켓 주소가 없으면 클라이언트가 넣은 헤더를 지운다', () => {
    const req = { headers: { [PEER_ADDR_HEADER]: '9.9.9.9' } as Record<string, unknown>, socket: {} }
    preload.stampPeerAddr(req)
    assert.equal(req.headers[PEER_ADDR_HEADER], undefined)
  })
})

describe('엔트리포인트·preload 실행', () => {
  const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-ep-')).replace(/\\/g, '/')
  /** 엔트리포인트의 /app 경로를 임시 디렉터리로 바꾼 사본(로직은 그대로). 검사에서 막히면 db push 전에 끝난다. */
  const copyWithApp = (appDir: string) => {
    const src = read('docker-entrypoint.sh').replaceAll('/app/peer-addr-preload.cjs', `${appDir}/peer-addr-preload.cjs`)
    const f = path.join(appDir, 'entrypoint.sh')
    fs.writeFileSync(f, src)
    return f
  }
  const secret = 'x'.repeat(40) // 길이 검사용 더미(서명에 쓰지 않음)
  // cwd = 임시 디렉터리 → 검사를 통과하면 다음 단계(prisma db execute)는 node_modules가 없어 실패한다(실제 DB를 건드리지 않음).
  const run = (script: string, env: Record<string, string>) =>
    spawnSync('sh', [script, 'true'], { cwd: path.dirname(script), env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
  const PASSED_CHECKS = /Prisma pre-push SQL/

  it('결정 B: preload가 없고 TRUST_PROXY도 아니면 경고만 하고 다음 단계(스키마)로 간다', { skip: !hasSh }, () => {
    const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: 'entrypoint-test-dummy', AUTH_SECRET: secret })
    assert.match(r.stderr, /경고: .*peer-addr-preload\.cjs 가 없고 TRUST_PROXY=1도 아닙니다/)
    assert.match(r.stdout, PASSED_CHECKS)
  })
  it('결정 E: KTL_AUTH_AES_KEY가 없거나 공백이어도 경고만 하고 다음 단계로 간다', { skip: !hasSh }, () => {
    for (const k of ['', '   ']) {
      const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: k, AUTH_SECRET: secret, TRUST_PROXY: '1' })
      assert.match(r.stderr, /경고: KTL_AUTH_AES_KEY 가 설정되지 않았습니다/)
      assert.match(r.stdout, PASSED_CHECKS)
    }
  })
  it('AUTH_SECRET이 없거나 32바이트 미만이면 exit 1', { skip: !hasSh }, () => {
    for (const s of ['', 'short', 'y'.repeat(31)]) {
      const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: 'entrypoint-test-dummy', AUTH_SECRET: s, TRUST_PROXY: '1' })
      assert.equal(r.status, 1, JSON.stringify(s))
      assert.match(r.stderr, /AUTH_SECRET 이 없거나 32바이트 미만/)
      assert.doesNotMatch(r.stdout, PASSED_CHECKS)
    }
  })
  it('node --require preload로 띄운 프로세스에 훅 표식이 선다(엔트리포인트가 거는 방식과 같음)', () => {
    const r = spawnSync(process.execPath, ['--require', PRELOAD, '-e', 'process.exit(globalThis[Symbol.for("wbs.peerAddrHook")]===true?0:3)'])
    assert.equal(r.status, 0)
    const n = spawnSync(process.execPath, ['-e', 'process.exit(globalThis[Symbol.for("wbs.peerAddrHook")]===true?0:3)'])
    assert.equal(n.status, 3)
  })
})
