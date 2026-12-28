// 근거(원본): work-library bf38b8d src/server/services/login-throttle.ts — 이식(테스트 러너 제약으로 src/lib에 둔다).
// 차이: scope 'ldap' 제거·'password'(이메일·비밀번호 로그인, 사번과 같은 숫자) 추가, 잠금 키 접두어 wl → wbs, 상대 import.
/**
 * 로그인 실패 횟수 제한 — KTL 그룹웨어 사번·비밀번호, KTL Google OTP, 이메일·비밀번호(앱 내 bcrypt 검증).
 *
 * 배경(2026-12-27): 테스트 배포 포트가 공유기 범위 규칙으로 인터넷에 열려 있는 것이 확인됐다. 그 전까지 `/api/auth/login`·`/api/auth/otp`는
 * 호출 제한이 전혀 없어, 인터넷에서 익명으로 회사 그룹웨어 AD 비밀번호·OTP를 무제한 대입할 수 있었다.
 *
 * 원칙
 *  - **업스트림(그룹웨어·LDAP) 호출 전에** 검사한다. 막힌 요청은 업스트림에 닿지 않는다.
 *  - 1차 방어 = 식별자(사번·LDAP 아이디, NFKC·trim·소문자) 버킷. **예약 후 환불**: 업스트림 호출 전에 사번 단위 잠금 안에서
 *    카운터를 원자적으로 올려 자리를 예약하고, 결과가 성공·연결 실패면 되돌린다. 결과적으로 자격 증명 거부만 남는다.
 *  - 2차 방어 = 전역·IP 버킷(분산 대입·한 클라이언트의 여러 사번 대입을 늦춤). **실제 거부가 확인된 뒤에만 1 올린다(사후 계수)**,
 *    호출 전에는 읽기(SELECT)로만 확인한다. 예약·환불이 없으므로 환불 실패나 프로세스 중단으로 카운트가 부풀지 않는다 —
 *    틀린다면 항상 **과소 계수** 쪽이다(밖에서 한 대로 전사 로그인을 막는 과다 계수보다 덜 위험). 선검사와 사후 계수 사이에
 *    업스트림 호출 중인 요청만큼 한도를 넘을 수 있는데, 그 수는 업스트림 게이트 동시 상한(LOGIN_GATES.upstream)으로 묶인다.
 *  - **DB 부하 상한**(2026-12-27 검증 실측 후속): 사번 잠금은 `pg_try_advisory_xact_lock`(기다리지 않음)이고, 경합하면 혼잡(busy → 429)으로
 *    돌려준다. 잠금 키는 사번 단위라 경합으로 밀려나는 것은 그 사번뿐이다(그 사번은 어차피 실패 3회로 잠글 수 있다 — 새 피해 없음).
 *    전역·IP 행은 사번 트랜잭션 밖에서 단일 UPDATE로만 건드리므로 서로 다른 사번이 한 행을 두고 줄 서지 않는다.
 *    프로세스 내 게이트가 로그인 경로의 동시 DB 작업 수를 고정한다(./login-gate.ts).
 *  - 클라이언트 IP: 소켓 원격 주소(preload), 소켓 상대가 TRUSTED_PROXY_CIDRS(tls-edge)면 전달 헤더, 또는 TRUST_PROXY=1의 XFF(src/lib/client-ip.ts).
 *    판정된 주소가 공인일 때만 IP 버킷·게이트 IP당 자리·전역 차단을 켠다. 사설·클러스터 대역·주소 불명이면 IP 버킷·IP당 자리 없음,
 *    전역은 관찰용 계수만(src/lib/ip-class.ts, 2026-12-28 3차 결정 — 기본 설정만으로 한 사람이 전원을 막지 못하게).
 */
import type { PrismaClient } from '@prisma/client'
import { ConcurrencyGate, type GateOptions } from './login-gate'
import { isPublicIp } from './ip-class'
import { canonicalIp } from './cidr'
import { consumeRateLimit, decrementBucket, incrementBucket, maybeCleanup, peekBucket } from './rate-limit'
import { dbClock, shortLockTimeout, tryAdvisoryXactLock } from './locks'

export type LoginScope = 'ktl' | 'otp' | 'password'
export type UpstreamOutcome = 'ok' | 'rejected' | 'unreachable'

export interface Rule {
  idFails: number
  idWindowSec: number
  /** 식별자별 장기(하루) 상한 — OTP처럼 짧은 창을 반복해 조금씩 대입하는 것을 막는다. */
  idDayFails?: number
  ipFails: number
  ipWindowSec: number
  globalFails?: number
  globalWindowSec?: number
  /**
   * 업스트림 "연결 실패"(unreachable) 상한 — 식별자별. unreachable은 자격 증명 실패로 세지 않지만(그룹웨어 장애 중 잠김 방지),
   * 2xx 비객체 JSON(배열·null·문자열·빈 본문·HTML 200)도 unreachable로 분류되므로 그 경로가 대입 창이 되지 않게 느슨하게 센다.
   */
  unreachFails: number
  unreachWindowSec: number
}

/**
 * AD 계정 잠금보다 먼저 걸리게(2026-12-27 결정): 회사 AD 잠금 임계값을 아직 모른다 → 가정하지 않고 낮게 둔다.
 * 사번·LDAP 아이디는 **임의의 30분 구간에 실패 3회 이하**(고정 창 + 직전 창 합산 = 롤링 보장, 창 경계에서 2배로 몰리지 않음),
 * 하루 10회 이하. AD 임계값이 4회 이상이고 잠금 카운터 초기화 시간이 30분 이하이면 앱이 먼저 막는다.
 * 다른 시스템에서 낸 같은 계정의 AD 실패는 앱이 알 수 없으므로 합산되지 않는다. **AD 임계값 확인 뒤 재조정 필요.**
 */
export const LOGIN_THROTTLE: Record<LoginScope, Rule> = {
  // 사번·비밀번호(AD): 사번당 롤링 30분 3회·하루 10회 실패, IP당 10분 30회, 전역 5분 100회 실패, 사번당 연결 실패 30분 10회
  ktl: { idFails: 3, idWindowSec: 1800, idDayFails: 10, ipFails: 30, ipWindowSec: 600, globalFails: 100, globalWindowSec: 300, unreachFails: 10, unreachWindowSec: 1800 },
  // OTP(6자리): 사번당 10분 5회, 하루 20회 실패. 비밀번호 단계를 통과해야 닿는 경로라 전역 상한은 두지 않는다.
  otp: { idFails: 5, idWindowSec: 600, idDayFails: 20, ipFails: 30, ipWindowSec: 600, unreachFails: 10, unreachWindowSec: 1800 },
  // 이메일·비밀번호(web-wbs-hub 고유, 주인 결정 — 사번 경로와 같은 숫자): 정규화 이메일당 롤링 30분 3회·하루 10회 실패,
  // IP당 10분 30회, 전역 5분 100회 실패. 이 경로는 외부 호출이 없어 unreachable이 나지 않는다(상한 값은 형식상 사번과 같게 둔다).
  password: { idFails: 3, idWindowSec: 1800, idDayFails: 10, ipFails: 30, ipWindowSec: 600, globalFails: 100, globalWindowSec: 300, unreachFails: 10, unreachWindowSec: 1800 },
}

const DAY = 86400

/**
 * 프로세스 내 게이트 설정(근거)
 *  - db: 로그인 경로의 **모든** DB 작업(선검사 SELECT·사번 트랜잭션·만료 정리·결과 반영·이메일 로그인의 사용자 조회)을 동시에 2개까지만.
 *    Prisma 기본 커넥션 풀은 "물리 CPU×2+1"(최소 3)이므로 1코어에서도 다른 화면용 커넥션이 최소 1개 남는다.
 *    예약 1회는 짧은 쿼리 몇 개(수 ms)라 2개로도 초당 수백 건을 처리한다. 꽉 차면 1초까지 메모리에서 기다리고(커넥션을 쥐지 않음),
 *    그래도 못 들어가면 busy(429). 결과 반영(환불·사후 계수)만은 버리지 않고 줄 맨 앞에서 기다린다(runPriority).
 *  - 대기열 256·IP당 4(공인 주소에만 — 사설·클러스터 대역·주소 불명은 IP당 상한 없음, src/lib/ip-class.ts): 클라이언트 하나는 자리 4개만 쥐므로, 게이트 전체(8+256)를 채워 정상 로그인을 밀어내려면 공격자가
 *    IP 66개 이상을 동시에 써야 한다(실측: 대기열 32일 때는 IP 10개로 정상 로그인 79/80이 busy). 대기는 메모리의 Promise뿐이고,
 *    대기 중인 공격 요청은 대부분 DB에서 수 ms 만에 한도 초과로 끝나므로 줄이 길어도 정상 요청의 대기는 짧다.
 *  - upstream: 예약부터 그룹웨어 응답·사후 계수까지 동시에 8개까지(커넥션은 쥐지 않는다). 전역·IP 사후 계수의 초과분 상한이자,
 *    그룹웨어로 나가는 동시 호출 상한. 한 IP는 4개까지 — 클라이언트 하나가 자리를 다 쥐고(그룹웨어 응답 최대 10초) 다른 사람을 밀어내지 못하게.
 * 공격 트래픽이 게이트를 채우면 그동안 다른 사람의 로그인도 429가 될 수 있다(로그인 가용성). 대신 WBS의 다른 화면·쿼리는 영향받지 않는다.
 */
export const LOGIN_GATE_OPTIONS: { db: GateOptions; upstream: GateOptions } = {
  db: { concurrency: 2, maxQueue: 256, maxWaitMs: 1000, maxPerIp: 4 },
  upstream: { concurrency: 8, maxQueue: 256, maxWaitMs: 3000, maxPerIp: 4 },
}

/**
 * 시스템 관리자 예외 계정(ADMIN_EMAIL)의 이메일 로그인 규칙(2026-12-28 총괄 결정): 하루 한도(id-day 10회)만 뺀다.
 * 롤링 30분 3회·IP·전역·연결 실패 한도는 이메일 로그인과 같다. 이유: 하루 한도는 남이 관리자 주소로 10번 틀려 주기만 하면
 * 관리자를 하루 종일 잠글 수 있다(유일한 비상 입구가 막힘). 대신 주소당 대입 상한이 하루 10회 → 30분 3회(하루 최대 144회)로 늘어나므로
 * 관리자 비밀번호는 길고 무작위여야 한다(24자 이상 무작위 — 배포 문서).
 * 적용 판정은 입력 이메일 = ADMIN_EMAIL(정규화)로만 한다(src/lib/auth-handlers.ts handlePasswordLogin).
 */
export const PASSWORD_ADMIN_RULE: Rule = { ...LOGIN_THROTTLE.password, idDayFails: undefined }

export interface LoginGates {
  db: ConcurrencyGate
  upstream: ConcurrencyGate
}

export const LOGIN_GATES: LoginGates = {
  db: new ConcurrencyGate(LOGIN_GATE_OPTIONS.db),
  upstream: new ConcurrencyGate(LOGIN_GATE_OPTIONS.upstream),
}

/** 예약 트랜잭션 옵션: 커넥션을 오래 기다리거나 쥐지 않는다. 초과하면 busy(429). */
const TX_OPTIONS = { maxWait: 500, timeout: 2000 } as const
/** 사번 잠금을 놓쳤을 때 한 번만 다시 시도하기 전 대기(같은 사용자의 이중 제출이 곧바로 429가 되지 않게). */
const LOCK_RETRY_DELAY_MS = 30

export const LOGIN_THROTTLED_MESSAGE = '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.'
export const LOGIN_BUSY_MESSAGE = '로그인 요청이 몰려 있습니다. 잠시 후 다시 시도해 주세요.'

/** 버킷 키에 쓰는 식별자 정규화(대소문자·전각·공백 차이로 한도를 우회하지 못하게). 길이도 자른다. */
export function throttleId(id: string): string {
  return id.normalize('NFKC').trim().toLowerCase().slice(0, 128)
}

type BucketKey = { key: string; limit: number; windowSec: number; rolling?: boolean; observeOnly?: boolean }

/**
 * 전역·IP 버킷(사후 계수). 순서 = 전역 → IP. ip = **공인** 접속자 주소(attemptLogin이 판정, 아니면 null).
 *  - 공인 주소: 전역(5분 100회)·IP(10분 30회) 모두 선검사·사후 계수(기존 값 그대로).
 *  - 사설·클러스터 대역·주소 불명(ip null): IP 버킷 없음, 전역은 **관찰용 별도 키** `login-fail:<scope>:global-observe`에만 센다
 *    (선검사 없음 — observeOnly). 공인 요청이 선검사하는 `:global`과 키를 나눠, 사설 쪽 실패가 공인 사용자의 전역 차단도 만들지 못하게 한다.
 *    한 사람이 SNAT·프록시 주소 뒤에서 101회 틀려 전사 로그인을 막지 못하게(2026-12-28 3차 결정). 식별자 한도는 그대로.
 */
function wideKeys(scope: LoginScope, ip: string | null, r: Rule): BucketKey[] {
  const out: BucketKey[] = []
  if (r.globalFails && r.globalWindowSec) {
    out.push(ip === null
      ? { key: `login-fail:${scope}:global-observe`, limit: r.globalFails, windowSec: r.globalWindowSec, observeOnly: true }
      : { key: `login-fail:${scope}:global`, limit: r.globalFails, windowSec: r.globalWindowSec })
  }
  if (ip) out.push({ key: `login-fail:${scope}:ip:${ip}`, limit: r.ipFails, windowSec: r.ipWindowSec })
  return out
}

/** 식별자 버킷(사번 잠금 안에서 예약). */
function idKeys(scope: LoginScope, tid: string, r: Rule): { fail: BucketKey[]; unreach: BucketKey } {
  const fail: BucketKey[] = []
  // rolling: 직전 창의 실패도 합산해 판정한다 → 임의의 windowSec 구간 안 실패가 limit을 넘지 않는다.
  // OTP를 뺀 식별자(사번·이메일)에 적용(OTP는 AD 잠금과 무관 — 기존 고정 창 + 하루 상한 유지).
  fail.push({ key: `login-fail:${scope}:id:${tid}`, limit: r.idFails, windowSec: r.idWindowSec, rolling: scope !== 'otp' })
  // 하루 상한은 롤링이 아닌 고정 창(UTC 00:00 = KST 09:00 리셋)이다 — 의도: 상한의 목적은 "짧은 창 반복 대입의 총량 제한"이고
  // 롤링 30분 3회가 AD 보호를 이미 맡는다. 롤링 24시간 기준으로는 경계 양쪽 합쳐 최대 2배(사번 20회)까지 가능.
  if (r.idDayFails) fail.push({ key: `login-fail:${scope}:id-day:${tid}`, limit: r.idDayFails, windowSec: DAY })
  return { fail, unreach: { key: `login-unreach:${scope}:id:${tid}`, limit: r.unreachFails, windowSec: r.unreachWindowSec } }
}

interface Reservation {
  scope: LoginScope
  ip: string | null
  rule: Rule
  fail: BucketKey[]
  unreach: BucketKey
  now: Date
}

type ReserveResult = { kind: 'reserved'; reservation: Reservation } | { kind: 'throttled' } | { kind: 'busy' }

/** 커넥션 풀 대기 초과(P2024)·트랜잭션 시작 대기 초과(P2028)·lock_timeout(55P03) — 혼잡이지 서버 오류가 아니다. */
export function isBusyDbError(e: unknown): boolean {
  const err = e as { code?: string; meta?: { code?: string }; message?: string }
  if (err?.code === 'P2024' || err?.code === 'P2028' || err?.meta?.code === '55P03') return true
  return typeof err?.message === 'string' && /55P03|lock timeout|Unable to start a transaction|Transaction already closed/i.test(err.message)
}

async function reserveOnce(db: PrismaClient, scope: LoginScope, id: string, ip: string | null, rule: Rule): Promise<ReserveResult> {
  await maybeCleanup(db)
  // 1) 전역·IP는 읽기로만 선검사(쓰기 없음 — 이미 찼으면 사번 행도 만들지 않는다).
  const appNow = new Date()
  for (const k of wideKeys(scope, ip, rule)) {
    if (k.observeOnly) continue // 관찰용(사설·주소 불명 출처의 전역 계수) — 거부 판정에 쓰지 않는다
    if ((await peekBucket(db, k.key, k.windowSec, appNow)) >= k.limit) return { kind: 'throttled' }
  }
  // 2) 사번 단위 잠금(기다리지 않음) 안에서 DB 시각으로 창을 정하고 식별자 버킷을 예약한다.
  //    같은 식별자 요청은 직렬화되고 창 시각도 그 순서대로 증가하므로, 창 경계에서 "직전 창 쓰기가 늦게 도착"하는 경쟁으로 롤링 한도를 넘지 못한다.
  const tid = throttleId(id)
  const { fail, unreach } = idKeys(scope, tid, rule)
  const ks = [...fail, unreach]
  return db.$transaction(async (tx) => {
    // 식별자 행은 이 잠금 아래서만 올라가므로 행 잠금을 기다릴 일이 거의 없다(환불의 짧은 UPDATE와만 겹친다). 그래도 상한을 둔다.
    await shortLockTimeout(tx)
    if (!(await tryAdvisoryXactLock(tx, `wbs:login-throttle:${scope}:${tid}`))) return { kind: 'busy' } as const
    const now = await dbClock(tx)
    const taken: BucketKey[] = []
    const undo = async () => {
      for (const k of taken.reverse()) await decrementBucket(tx, k.key, k.windowSec, now)
    }
    try {
      for (const k of ks) {
        const r = await consumeRateLimit(tx, k.key, { limit: k.limit, windowSec: k.windowSec, now })
        taken.push(k)
        const prev = k.rolling ? await peekBucket(tx, k.key, k.windowSec, new Date(now.getTime() - k.windowSec * 1000)) : 0
        if (!r.allowed || r.count + prev > k.limit) {
          await undo()
          return { kind: 'throttled' } as const
        }
      }
    } catch (e) {
      // 트랜잭션 롤백이 증가분을 되돌리지만, 롤백 전 커넥션 오류 등에 대비해 명시적으로도 되돌린다(실패는 무시하고 원래 예외를 던짐).
      await undo().catch(() => {})
      throw e
    }
    return { kind: 'reserved', reservation: { scope, ip, rule, fail, unreach, now } } as const
  }, throttleHooks.txOptions)
}

async function reserve(db: PrismaClient, scope: LoginScope, id: string, ip: string | null, rule: Rule, gate: ConcurrencyGate): Promise<ReserveResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, LOCK_RETRY_DELAY_MS))
    let g
    try {
      g = await gate.run(ip, () => reserveOnce(db, scope, id, ip, rule))
    } catch (e) {
      if (isBusyDbError(e)) return { kind: 'busy' }
      throw e
    }
    if (!g.ok) return { kind: 'busy' }
    if (g.value.kind !== 'busy') return g.value
  }
  return { kind: 'busy' }
}

/** 오류는 삼키고 로그만(요청 결과를 바꾸지 않는다). 키는 식별자가 들어 있어 남기지 않는다. */
async function quietly(what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (e) {
    console.error(`[login-throttle] ${what} 실패:`, (e as { code?: string })?.code ?? (e as Error)?.name)
  }
}

/** 테스트용 주입점(시험에서만 바꾼다). */
export const throttleHooks = {
  /** 전역·IP 사후 계수 쓰기. 실패를 주입하는 시험용. */
  countWide: (db: PrismaClient, k: { key: string; windowSec: number }) => incrementBucket(db, k.key, k.windowSec, new Date()),
  /** 식별자 버킷 환불. 실패를 주입하는 시험용. */
  refund: (db: PrismaClient, k: { key: string; windowSec: number }, now: Date) => decrementBucket(db, k.key, k.windowSec, now),
  /**
   * 예약 트랜잭션 옵션(운영값 TX_OPTIONS). 통합 시험이 '느린 DB에서도 판정이 같은가'를 볼 때만 늘린다
   * (대기 한도 자체를 보는 시험은 운영값 그대로). 운영 코드에서는 바꾸지 않는다.
   */
  txOptions: { ...TX_OPTIONS } as { maxWait: number; timeout: number },
}

/**
 * 결과 반영(실패해도 던지지 않는다 — 방향은 아래 표).
 *  - ok          : 식별자 실패·연결 실패 예약을 환불. (환불 실패 → 그 식별자만 과다 계수, 창이 지나면 사라짐)
 *  - rejected    : 연결 실패 예약만 환불하고 전역·IP에 1 사후 계수. (사후 계수 실패 → 전역·IP 과소 계수)
 *  - unreachable : 식별자 실패 예약을 환불(연결 실패 예약은 남김 — 사번당 30분 10회 상한).
 */
async function settle(db: PrismaClient, r: Reservation, outcome: UpstreamOutcome): Promise<void> {
  const refunds = outcome === 'ok' ? [...r.fail, r.unreach] : outcome === 'rejected' ? [r.unreach] : r.fail
  for (const k of [...refunds].reverse()) await quietly('환불', () => throttleHooks.refund(db, k, r.now))
  if (outcome === 'rejected') {
    for (const k of wideKeys(r.scope, r.ip, r.rule)) await quietly('전역·IP 계수', () => throttleHooks.countWide(db, k))
  }
}

export type LoginAttemptResult<T> =
  /** 실패 한도 초과 → 429(OTP는 pending 쿠키도 지운다). 업스트림은 호출하지 않았다. */
  | { kind: 'throttled' }
  /** 혼잡(게이트가 꽉 참·같은 사번 잠금 경합·DB 커넥션 대기 초과) → 429. 한도와 무관하니 OTP pending 쿠키는 유지. */
  | { kind: 'busy' }
  | { kind: 'done'; outcome: UpstreamOutcome; value: T }

export interface AttemptOptions {
  /** 규칙 덮어쓰기(창 길이·한도). 운영에서는 관리자 예외(PASSWORD_ADMIN_RULE)에만 쓴다. 그 밖은 시험용. */
  rule?: Rule
  /** 시험용 게이트 주입. */
  gates?: LoginGates
}

/**
 * 실패 횟수 제한을 건 로그인 시도: 예약 → 업스트림 호출 → 결과 반영을 한 함수로 묶는다(라우트는 업스트림 호출만 넘긴다).
 * upstream이 던지면 연결 실패로 반영하고 그대로 던진다(식별자 실패 예약은 환불, 연결 실패 상한에는 1 남음).
 */
export async function attemptLogin<T>(
  db: PrismaClient,
  input: {
    scope: LoginScope
    id: string
    ip: string | null
    /** 주소 기준 한도를 켤지(client-ip ClientIpInfo.ipLimits). 생략하면 정규화한 주소가 공인일 때만. */
    ipLimits?: boolean
  },
  upstream: () => Promise<{ outcome: UpstreamOutcome; value: T }>,
  opts: AttemptOptions = {},
): Promise<LoginAttemptResult<T>> {
  const { scope, id } = input
  // 주소 기준 한도(IP 버킷·게이트 IP당 자리·전역 차단)는 **공인 주소일 때만** 켠다(src/lib/ip-class.ts — 기본 설정만으로 안전).
  // 사설·클러스터 대역·주소 불명이면 null: IP 버킷·IP당 자리 없음, 전역은 관찰용 계수만. 식별자 한도·게이트 전체 자리는 그대로.
  // input.ip는 src/lib/client-ip.ts가 판정한 접속자 주소(신뢰 프록시면 전달 헤더의 사용자 주소, 헤더가 없으면 프록시 주소).
  // 정규화는 canonicalIp 하나(4차 결정 a) — 같은 주소의 표기 변형이 서로 다른 버킷·게이트 키가 되지 않게 여기서도 한 번 더 맞춘다.
  const addr = canonicalIp(input.ip)
  const ip = addr && (input.ipLimits ?? isPublicIp(addr)) ? addr : null
  const rule = opts.rule ?? LOGIN_THROTTLE[scope]
  const gates = opts.gates ?? LOGIN_GATES
  const g = await gates.upstream.run(ip, async (): Promise<LoginAttemptResult<T>> => {
    const r = await reserve(db, scope, id, ip, rule, gates.db)
    if (r.kind !== 'reserved') return r
    // 결과 반영도 DB 작업이라 DB 게이트 안에서 하되, 버리지 않고 줄 맨 앞에서 기다린다(runPriority) —
    // 그래서 로그인 경로가 동시에 쥐는 DB 커넥션은 항상 DB 게이트 동시 수(2) 이하다.
    let res: { outcome: UpstreamOutcome; value: T }
    try {
      res = await upstream()
    } catch (e) {
      await gates.db.runPriority(() => settle(db, r.reservation, 'unreachable'))
      throw e
    }
    await gates.db.runPriority(() => settle(db, r.reservation, res.outcome))
    return { kind: 'done', outcome: res.outcome, value: res.value }
  })
  return g.ok ? g.value : { kind: 'busy' }
}
