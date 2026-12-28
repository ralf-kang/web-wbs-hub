/**
 * DB 기반 고정 창(fixed window) 카운터 — 로그인 실패 한도 저장소(재시작해도 유지).
 * 근거(원본): work-library bf38b8d src/lib/rate-limit.ts — 이식. 차이: OtpCode 정리 제외(이 서비스에는 앱 인증번호 테이블이 없다).
 *
 * 원자성: (key, windowStart) 행을 createMany({skipDuplicates})로 보장한 뒤 `update ... increment`로 올린다.
 * 증가는 단일 `UPDATE ... SET count = count + 1 ... RETURNING` 문이라 동시 호출에도 카운트가 정확하고,
 * 반환된 count로 허용 여부를 판정한다(읽고-쓰기 분리 없음). prisma.upsert는 쓰지 않는다
 * (동시 첫 호출이 둘 다 INSERT를 시도해 P2002가 나는 비원자 함정).
 */
import type { Prisma, PrismaClient } from '@prisma/client'

export type Db = PrismaClient | Prisma.TransactionClient

export function windowStartOf(now: Date, windowSec: number): Date {
  const ms = windowSec * 1000
  return new Date(Math.floor(now.getTime() / ms) * ms)
}

/** 카운터를 1 올리고 올린 뒤의 값을 돌려준다. */
export async function incrementBucket(db: Db, key: string, windowSec: number, now: Date = new Date()): Promise<number> {
  const windowStart = windowStartOf(now, windowSec)
  for (let attempt = 0; attempt < 2; attempt++) {
    await db.rateLimitBucket.createMany({ data: [{ key, windowStart, count: 0 }], skipDuplicates: true })
    try {
      const row = await db.rateLimitBucket.update({
        where: { key_windowStart: { key, windowStart } },
        data: { count: { increment: 1 } },
        select: { count: true },
      })
      return row.count
    } catch (e) {
      // 정리 작업이 막 지운 경우(P2025)에만 한 번 더 시도
      if ((e as { code?: string }).code !== 'P2025' || attempt === 1) throw e
    }
  }
  throw new Error('unreachable')
}

/** 증가시키고 한도 이내면 allowed. count는 이번 호출을 포함한 값. */
export async function consumeRateLimit(
  db: Db,
  key: string,
  opts: { limit: number; windowSec: number; now?: Date },
): Promise<{ allowed: boolean; count: number }> {
  const count = await incrementBucket(db, key, opts.windowSec, opts.now)
  return { allowed: count <= opts.limit, count }
}

/**
 * 같은 창의 카운터를 1 내린다(0 아래로는 내리지 않음). 시도를 먼저 예약(consumeRateLimit)하고
 * 결과가 "세지 않을 것"(성공·연결 실패·한도 초과로 거절)으로 판명되면 되돌릴 때 쓴다. now는 예약 때와 같은 값을 넘길 것.
 */
export async function decrementBucket(db: Db, key: string, windowSec: number, now: Date = new Date()): Promise<void> {
  const windowStart = windowStartOf(now, windowSec)
  await db.rateLimitBucket.updateMany({ where: { key, windowStart, count: { gt: 0 } }, data: { count: { decrement: 1 } } })
  // 되돌려서 0이 된 행은 지운다(익명 요청이 공용 DB에 빈 행을 쌓지 않게). 동시에 다른 요청이 올린 행은 count>0이라 남는다.
  await db.rateLimitBucket.deleteMany({ where: { key, windowStart, count: { lte: 0 } } })
}

/** 증가 없이 현재 창의 값만 읽는다(실패 횟수 선검사용). */
export async function peekBucket(db: Db, key: string, windowSec: number, now: Date = new Date()): Promise<number> {
  const row = await db.rateLimitBucket.findUnique({
    where: { key_windowStart: { key, windowStart: windowStartOf(now, windowSec) } },
    select: { count: true },
  })
  return row?.count ?? 0
}

const BUCKET_RETENTION_MS = 2 * 24 * 3600 * 1000

/** 만료 행 정리(크론 불필요). RateLimitBucket 2일 경과분 삭제. */
export async function cleanupStaleRows(db: Db, now: Date = new Date()): Promise<void> {
  await db.rateLimitBucket.deleteMany({ where: { windowStart: { lt: new Date(now.getTime() - BUCKET_RETENTION_MS) } } })
}

/** 요청 처리 중 가끔(기본 1%) 정리. 실패해도 요청에는 영향 없음. */
export async function maybeCleanup(db: Db, probability = 0.01, rand: () => number = Math.random): Promise<void> {
  if (rand() >= probability) return
  try {
    await cleanupStaleRows(db)
  } catch {
    // best-effort
  }
}
