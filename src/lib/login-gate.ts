// 근거(원본): work-library bf38b8d src/lib/login-gate.ts — 그대로 이식(상대 import만 바꿈).
/**
 * 프로세스 내 동시 실행 상한(세마포어) — 익명 로그인 경로가 앱 전체 자원(DB 커넥션·그룹웨어 호출)을 차지하지 못하게 한다.
 *
 * 왜(2026-12-27 검증 실측): 같은 사번 동시 500건을 유지하면 로그인 예약 트랜잭션들이 DB 커넥션을 쥔 채 잠금을 기다려
 * 다른 화면의 쿼리(user.count)가 p50 약 2초로 느려지고, 공격 요청 일부가 트랜잭션 시작 대기 초과(500)로 끝났다.
 * 이 게이트는 "동시에 DB·그룹웨어에 들어가는 로그인 요청 수"를 고정한다. 넘치면 짧게 줄을 세우고, 줄이 꽉 찼거나
 * 기다림이 길어지면 즉시 `busy`로 돌려준다(호출측은 429). 대기하는 동안은 아무 자원도 쥐지 않는다(메모리의 Promise뿐).
 *
 *  - concurrency : 동시에 실행되는 작업 수 상한
 *  - maxQueue    : 실행을 기다리는 작업 수 상한(넘치면 즉시 busy)
 *  - maxWaitMs   : 줄에서 기다리는 최대 시간(넘기면 busy)
 *  - maxPerIp    : 한 IP가 동시에 쥘 수 있는 자리(실행 + 대기) 상한 — 클라이언트 하나가 줄 전체를 채워 다른 사람을 밀어내지 못하게.
 *                  헤어핀 NAT 주소는 ipBudget 승수(5배)를 받는다(사내 여러 명이 한 주소).
 *                  IP를 모르면(null)·클러스터 내부 대역(LOGIN_IP_INTERNAL_CIDRS)이면 이 상한은 적용하지 않는다.
 *
 * 이 게이트는 부하 조절일 뿐 **한도의 정확성을 책임지지 않는다**(한도는 DB의 사번 단위 잠금·원자적 증가가 지킨다).
 * 인스턴스가 여러 대면 상한도 인스턴스 수만큼 곱해진다.
 */
import { ipBudget } from './ip-budget'

export type GateResult<T> = { ok: true; value: T } | { ok: false }

export interface GateOptions {
  concurrency: number
  maxQueue: number
  maxWaitMs: number
  maxPerIp: number
}

interface Waiter {
  resolve: (granted: boolean) => void
  /** 우선 대기(runPriority)는 시간 제한이 없다 */
  timer: ReturnType<typeof setTimeout> | undefined
}

export class ConcurrencyGate {
  private running = 0
  private readonly queue: Waiter[] = []
  private readonly perIp = new Map<string, number>()

  constructor(readonly opts: GateOptions) {}

  /** 테스트·관측용 현재 상태 */
  stats(): { running: number; queued: number } {
    return { running: this.running, queued: this.queue.length }
  }

  /** 자리를 얻으면 fn을 실행해 {ok:true}, 못 얻으면 fn을 부르지 않고 {ok:false}. fn이 던지면 자리를 돌려주고 그대로 던진다. */
  async run<T>(ip: string | null, fn: () => Promise<T>): Promise<GateResult<T>> {
    // 클러스터 내부 대역(LOGIN_IP_INTERNAL_CIDRS)은 호출측(attemptLogin)이 ip를 null로 넘긴다 → IP당 자리 상한 없음, 전체 자리는 그대로.
    if (ip !== null) {
      const n = this.perIp.get(ip) ?? 0
      // IP당 자리도 IP 단위 예산이라 헤어핀 NAT 주소에는 같은 승수(ipBudget, 5배)를 준다 — 사내 사용자 여럿이 한 주소로 보이므로.
      // 이 주소는 소켓 원격 주소(preload)로만 판정되고 클라이언트 헤더로는 만들 수 없다(XFF 무시) — 공유기 안쪽(사내)에서 헤어핀으로 들어온 연결만 이 주소가 된다.
      // 승수는 이 IP의 몫만 늘릴 뿐 전체 자리(concurrency·maxQueue)는 그대로다.
      if (n >= ipBudget(this.opts.maxPerIp, ip)) return { ok: false }
      this.perIp.set(ip, n + 1)
    }
    try {
      if (!(await this.acquire())) return { ok: false }
      try {
        return { ok: true, value: await fn() }
      } finally {
        this.release()
      }
    } finally {
      if (ip !== null) {
        const n = (this.perIp.get(ip) ?? 1) - 1
        if (n <= 0) this.perIp.delete(ip)
        else this.perIp.set(ip, n)
      }
    }
  }

  /**
   * 버리지 않는 실행: 자리가 없으면 **줄 맨 앞에서** 시간 제한 없이 기다린다(maxQueue·maxWaitMs·maxPerIp 무시).
   * 이미 시작한 로그인의 마무리(환불·사후 계수)용 — 버리면 성공한 사용자가 실패로 남아 잠길 수 있고, 앞에 세우면 쥐고 있는 업스트림 자리를 빨리 돌려준다.
   */
  async runPriority<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running < this.opts.concurrency) this.running++
    else await new Promise<boolean>((resolve) => this.queue.unshift({ resolve, timer: undefined }))
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  private acquire(): Promise<boolean> {
    if (this.running < this.opts.concurrency) {
      this.running++
      return Promise.resolve(true)
    }
    if (this.queue.length >= this.opts.maxQueue) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const w: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const i = this.queue.indexOf(w)
          if (i >= 0) this.queue.splice(i, 1)
          resolve(false)
        }, this.opts.maxWaitMs),
      }
      this.queue.push(w)
    })
  }

  private release(): void {
    const next = this.queue.shift()
    if (next) {
      // 자리를 그대로 넘긴다(running 수 유지)
      if (next.timer) clearTimeout(next.timer)
      next.resolve(true)
    } else {
      this.running--
    }
  }
}
