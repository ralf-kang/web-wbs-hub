/** 프로세스 내 동시 실행 상한(src/lib/login-gate.ts) — 로그인 경로가 DB 커넥션·그룹웨어 호출을 일정 수 이상 쥐지 못하게. */
// 근거(원본 시험): work-library bf38b8d tests/login-gate.test.ts — vitest → node:test 변환(검사 내용 동일).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ConcurrencyGate } from '../src/lib/login-gate'
import { LOGIN_GATE_OPTIONS, isBusyDbError } from '../src/lib/login-throttle'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('ConcurrencyGate', () => {
  it('동시 실행은 concurrency를 넘지 않고, 줄이 넘치면 fn을 부르지 않고 즉시 거절', async () => {
    const g = new ConcurrencyGate({ concurrency: 2, maxQueue: 3, maxWaitMs: 5000, maxPerIp: 100 })
    let live = 0
    let peak = 0
    let calls = 0
    const job = async () => {
      calls++
      live++
      peak = Math.max(peak, live)
      await sleep(20)
      live--
      return 1
    }
    const res = await Promise.all(Array.from({ length: 10 }, () => g.run(null, job)))
    assert.equal(peak, 2)
    assert.equal((res.filter((r) => r.ok)).length, 5) // 실행 2 + 대기 3
    assert.equal(calls, 5)
    assert.deepEqual(g.stats(), { running: 0, queued: 0 })
  })

  it('줄에서 maxWaitMs를 넘기면 거절(대기 중에는 자원을 쥐지 않는다)', async () => {
    const g = new ConcurrencyGate({ concurrency: 1, maxQueue: 10, maxWaitMs: 30, maxPerIp: 100 })
    const slow = g.run(null, () => sleep(200))
    const t = Date.now()
    const r = await g.run(null, async () => 1)
    assert.equal(r.ok, false)
    assert.ok((Date.now() - t) < (150))
    await slow
    assert.deepEqual(g.stats(), { running: 0, queued: 0 })
  })

  it('한 IP는 maxPerIp 자리까지만 — 다른 IP·IP 모름(null)은 영향 없음', async () => {
    const g = new ConcurrencyGate({ concurrency: 10, maxQueue: 10, maxWaitMs: 1000, maxPerIp: 2 })
    const hold = () => sleep(30)
    const res = await Promise.all([g.run('1.1.1.1', hold), g.run('1.1.1.1', hold), g.run('1.1.1.1', hold), g.run('2.2.2.2', hold), g.run(null, hold)])
    assert.deepEqual(res.map((r) => r.ok), [true, true, false, true, true])
    // 끝나면 자리 반환
    assert.equal((await g.run('1.1.1.1', async () => 1)).ok, true)
  })

  it('fn이 던지면 자리를 돌려주고 그대로 던진다', async () => {
    const g = new ConcurrencyGate({ concurrency: 1, maxQueue: 0, maxWaitMs: 10, maxPerIp: 1 })
    await assert.rejects(g.run('1.1.1.1', async () => Promise.reject(new Error('x'))), /x/)
    assert.deepEqual((await g.run('1.1.1.1', async () => 2)), { ok: true, value: 2 })
  })

  it('운영 설정: DB 게이트는 Prisma 최소 풀(3)보다 작고, 업스트림 게이트는 한 IP가 다 쥘 수 없다', () => {
    assert.ok((LOGIN_GATE_OPTIONS.db.concurrency) <= (2))
    assert.ok((LOGIN_GATE_OPTIONS.upstream.maxPerIp) < (LOGIN_GATE_OPTIONS.upstream.concurrency))
    assert.ok((LOGIN_GATE_OPTIONS.db.maxPerIp) < (LOGIN_GATE_OPTIONS.db.maxQueue))
  })
})

describe('isBusyDbError — 혼잡은 500이 아니라 429', () => {
  it('P2024(풀 대기)·P2028(트랜잭션 시작 대기)·55P03(lock_timeout)은 혼잡, 그 밖은 아님', async () => {
    assert.equal(isBusyDbError({ code: 'P2024' }), true)
    assert.equal(isBusyDbError({ code: 'P2028', message: 'Transaction API error: Unable to start a transaction in the given time.' }), true)
    assert.equal(isBusyDbError({ code: 'P2010', meta: { code: '55P03' } }), true)
    assert.equal(isBusyDbError({ message: 'canceling statement due to lock timeout' }), true)
    assert.equal(isBusyDbError({ code: 'P1001' }), false)
    assert.equal(isBusyDbError(new Error('boom')), false)
    assert.equal(isBusyDbError(undefined), false)
  })
})

describe('ConcurrencyGate.runPriority — 시작한 로그인의 마무리는 버리지 않는다', () => {
  it('줄이 꽉 차고 대기 시간이 짧아도 버리지 않고, 일반 대기보다 먼저 실행되며, 동시 실행 상한은 지킨다', async () => {
    const g = new ConcurrencyGate({ concurrency: 1, maxQueue: 1, maxWaitMs: 1000, maxPerIp: 1 })
    const order: string[] = []
    let live = 0
    let peak = 0
    const job = (name: string, ms: number) => async () => {
      live++
      peak = Math.max(peak, live)
      await sleep(ms)
      order.push(name)
      live--
      return name
    }
    const a = g.run(null, job('a', 30)) // 실행 중
    const b = g.run(null, job('b', 5)) // 일반 대기(줄 1칸 다 참)
    const c = g.run(null, job('c', 5)) // 줄이 꽉 차 즉시 거절
    const p = g.runPriority(job('p', 5)) // 꽉 차도 버리지 않고 맨 앞
    assert.equal((await c).ok, false)
    await Promise.all([a, b, p])
    assert.deepEqual(order, ['a', 'p', 'b'])
    assert.equal(peak, 1)
    assert.deepEqual(g.stats(), { running: 0, queued: 0 })
  })
})

describe('ConcurrencyGate — 헤어핀 NAT(192.168.0.1) IP당 자리 5배(총괄 결정: IP 단위 예산만 5배)', () => {
  const HAIRPIN = '192.168.0.1'
  it('운영 설정에서 헤어핀 사용자 20명이 동시에 들어와도 서로 밀어내지 않고(20자리), 21번째부터 거절 — 다른 IP는 4자리 그대로', async () => {
    for (const opts of [LOGIN_GATE_OPTIONS.db, LOGIN_GATE_OPTIONS.upstream]) {
      const g = new ConcurrencyGate(opts)
      let release!: () => void
      const hold = new Promise<void>((r) => (release = r))
      const hair = Array.from({ length: 21 }, () => g.run(HAIRPIN, () => hold))
      const other = Array.from({ length: 5 }, () => g.run('203.0.113.9', () => hold))
      await sleep(5)
      release()
      const hr = await Promise.all(hair)
      const or = await Promise.all(other)
      assert.equal((hr.filter((r) => r.ok)).length, opts.maxPerIp * 5)
      assert.equal((or.filter((r) => r.ok)).length, opts.maxPerIp)
      assert.deepEqual(g.stats(), { running: 0, queued: 0 })
    }
  })
  it('승수는 그 IP의 몫만 늘리고 게이트 전체 자리(동시 + 대기)는 늘리지 않는다', async () => {
    const g = new ConcurrencyGate({ concurrency: 2, maxQueue: 3, maxWaitMs: 1000, maxPerIp: 4 })
    let release!: () => void
    const hold = new Promise<void>((r) => (release = r))
    const res = Array.from({ length: 20 }, () => g.run(HAIRPIN, () => hold))
    await sleep(5)
    assert.deepEqual(g.stats(), { running: 2, queued: 3 }) // 헤어핀 몫 20이어도 전체는 2 + 3
    release()
    assert.equal(((await Promise.all(res)).filter((r) => r.ok)).length, 5)
  })
  it('헤어핀이 아닌 사설 주소·IP 모름은 승수 없음', async () => {
    const g = new ConcurrencyGate({ concurrency: 100, maxQueue: 100, maxWaitMs: 1000, maxPerIp: 4 })
    let release!: () => void
    const hold = new Promise<void>((r) => (release = r))
    const a = Array.from({ length: 6 }, () => g.run('192.168.0.10', () => hold))
    await sleep(5)
    release()
    assert.equal(((await Promise.all(a)).filter((r) => r.ok)).length, 4)
  })
})
