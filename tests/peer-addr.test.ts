/**
 * 직접 노출 배치의 IP 판정: 소켓 원격 주소 preload + getClientIp.
 * 근거(원본 시험): work-library bf38b8d tests/peer-addr.test.ts → node:test. 차이: 이름 wbs, 엔트리포인트 구조(검사 블록이 db push 앞).
 *  - XFF·전용 헤더를 위조해도 IP가 바뀌지 않는다(실제 http 서버로 확인).
 *  - preload가 없는 프로세스에서는 전용 헤더를 믿지 않는다(null). 운영이면 로그인 경로를 503으로 막는다(fail closed).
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
  normalizeIp,
  peerAddrHookInstalled,
  resolveClientIp,
  trustProxyWarning,
} from '../src/lib/client-ip'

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
  it('IPv4-mapped IPv6 정규화·형식 검증', () => {
    assert.equal(normalizeIp('::ffff:118.10.20.30'), '118.10.20.30')
    assert.equal(normalizeIp('FE80::1'), 'fe80::1')
    assert.equal(normalizeIp('not-an-ip'), null)
    assert.equal(preload.normalizePeerAddr('::ffff:192.168.0.1'), '192.168.0.1')
    assert.equal(preload.normalizePeerAddr(undefined), '')
  })
  it('헤어핀(192.168.0.1)·사설 주소는 면제 없이 그 주소 그대로 — client-ip.ts에 사설 대역 분기 없음', () => {
    for (const a of ['192.168.0.1', '172.25.0.1', '10.0.0.7']) assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: a }), PROD, true), { ok: true, ip: a })
    assert.doesNotMatch(read('src/lib/client-ip.ts'), /192\.168|172\.(1[6-9]|2\d|3[01])\.|isPrivate|exempt/i)
  })
})

describe('fail closed: 운영인데 IP를 판정할 수 없으면 로그인 경로 503', () => {
  it('production + preload 없음 + TRUST_PROXY 없음 → {ok:false}, 기동 경고', () => {
    assert.equal(ipSourceMissing(PROD, false), true)
    assert.deepEqual(resolveClientIp(h({ [PEER_ADDR_HEADER]: '1.2.3.4' }), PROD, false), { ok: false })
    assert.match(trustProxyWarning(PROD, false) ?? '', /503/)
    assert.equal(ipSourceNotice(PROD, false), null)
  })
  it('preload 있음·TRUST_PROXY=1·개발이면 정상', () => {
    assert.equal(ipSourceMissing(PROD, true), false)
    assert.equal(ipSourceMissing(PROXY, false), false)
    assert.deepEqual(resolveClientIp(h({}), { NODE_ENV: 'development' }, false), { ok: true, ip: null })
    assert.match(ipSourceNotice(PROD, true) ?? '', /소켓 원격 주소/)
  })
  it('무인증 로그인 처리 3개(사번·OTP·이메일)는 모두 resolveClientIp를 거치고 실패하면 503(getClientIp 직접 호출 없음)', () => {
    const s = read('src/lib/auth-handlers.ts')
    assert.match(s, /return resolveClientIp\(req\.headers,/)
    assert.equal((s.match(/if \(!ip\.ok\) return err\(503, CLIENT_IP_UNAVAILABLE_MESSAGE\)/g) ?? []).length, 3)
    assert.doesNotMatch(s, /getClientIp\(/)
  })
})

describe('이미지·엔트리포인트·매니페스트', () => {
  it('Dockerfile이 preload를 복사, .dockerignore가 scripts를 빼지 않음, 엔트리포인트가 NODE_OPTIONS로 걸고 없으면 기동 거부', () => {
    assert.match(read('Dockerfile'), /COPY scripts\/peer-addr-preload\.cjs \/app\/peer-addr-preload\.cjs/)
    assert.match(read('Dockerfile'), /ENTRYPOINT \["\/app\/docker-entrypoint\.sh"\]/)
    const di = read('.dockerignore').split('\n').map((l) => l.trim())
    assert.ok(!di.some((l) => l === 'scripts' || l === 'scripts/' || l === '*.cjs' || l === '**/*.cjs'), '.dockerignore가 preload를 빼면 안 된다')
    const ep = read('docker-entrypoint.sh')
    assert.match(ep, /export NODE_OPTIONS="--require \/app\/peer-addr-preload\.cjs\$\{NODE_OPTIONS:\+ \$NODE_OPTIONS\}"/)
    assert.match(ep, /\[ ! -f \/app\/peer-addr-preload\.cjs \] && \[ "\$\{TRUST_PROXY:-\}" != "1" \]; then[\s\S]{0,300}exit 1/)
    // 필수 설정 검사 3개는 db push보다 앞(설정이 틀린 파드는 스키마를 건드리지 않는다), preload 설치는 exec 직전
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
  it('k8s 매니페스트가 command/args로 엔트리포인트를 우회하지 않고, KTL 키 Secret 참조가 optional이 아니다', () => {
    const app = read('k8s/app.yaml')
    assert.doesNotMatch(app, /^\s*(command|args):/m)
    const ktl = app.slice(app.indexOf('- name: KTL_AUTH_AES_KEY'), app.indexOf('- name: KTL_AUTH_BASE_URL'))
    assert.match(ktl, /key: KTL_AUTH_AES_KEY/)
    assert.doesNotMatch(ktl, /optional/)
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
  const run = (script: string, env: Record<string, string>) =>
    spawnSync('sh', [script, 'true'], { env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })

  it('preload가 없고 TRUST_PROXY도 아니면 exit 1 + 안내(db push 전)', { skip: !hasSh }, () => {
    const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: 'entrypoint-test-dummy', AUTH_SECRET: secret })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /peer-addr-preload\.cjs 가 없고 TRUST_PROXY=1도 아닙니다/)
    assert.doesNotMatch(r.stdout, /db push/)
  })
  it('KTL_AUTH_AES_KEY가 없거나 공백이면 exit 1', { skip: !hasSh }, () => {
    for (const k of ['', '   ']) {
      const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: k, AUTH_SECRET: secret, TRUST_PROXY: '1' })
      assert.equal(r.status, 1)
      assert.match(r.stderr, /KTL_AUTH_AES_KEY 가 설정되지 않았습니다/)
    }
  })
  it('AUTH_SECRET이 없거나 32바이트 미만이면 exit 1', { skip: !hasSh }, () => {
    for (const s of ['', 'short', 'y'.repeat(31)]) {
      const r = run(copyWithApp(tmp()), { KTL_AUTH_AES_KEY: 'entrypoint-test-dummy', AUTH_SECRET: s, TRUST_PROXY: '1' })
      assert.equal(r.status, 1, JSON.stringify(s))
      assert.match(r.stderr, /AUTH_SECRET 이 없거나 32바이트 미만/)
    }
  })
  it('node --require preload로 띄운 프로세스에 훅 표식이 선다(엔트리포인트가 거는 방식과 같음)', () => {
    const r = spawnSync(process.execPath, ['--require', PRELOAD, '-e', 'process.exit(globalThis[Symbol.for("wbs.peerAddrHook")]===true?0:3)'])
    assert.equal(r.status, 0)
    const n = spawnSync(process.execPath, ['-e', 'process.exit(globalThis[Symbol.for("wbs.peerAddrHook")]===true?0:3)'])
    assert.equal(n.status, 3)
  })
})
