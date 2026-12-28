/**
 * 트랜잭션 범위 advisory lock(PostgreSQL) — 로그인 한도 예약의 "읽고-판단-쓰기" 직렬화용.
 * 근거(원본): work-library bf38b8d src/server/services/locks.ts — 이식(이 저장소 테스트 러너 제약으로 src/lib에 둔다).
 * 이름은 항상 서버가 만든 상수 + ID(파라미터 바인딩). 인자 없는 고정 문장(dbClock·shortLockTimeout) 외 raw 쿼리 없음.
 */
import type { Prisma } from '@prisma/client'

/** 이 트랜잭션 안의 잠금 대기 상한을 500ms로(SET LOCAL — 트랜잭션이 끝나면 원래대로). 익명 경로가 행 잠금을 기다리며 커넥션을 쥐지 않게. */
export async function shortLockTimeout(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`
}

/** 기다리지 않는 트랜잭션 advisory lock. 다른 트랜잭션이 쥐고 있으면 즉시 false(커넥션을 쥔 채 줄 서지 않는다). */
export async function tryAdvisoryXactLock(tx: Prisma.TransactionClient, name: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${name})) AS locked`
  return rows[0]?.locked === true
}

/**
 * DB 서버의 현재 시각(clock_timestamp — 트랜잭션 시작 시각이 아니라 호출 시점). 잠금을 잡은 **뒤** 부르면
 * 같은 잠금을 쓰는 요청끼리 시각이 직렬화 순서대로 증가한다(앱 서버 시계·처리 지연과 무관한 창 계산용).
 */
export async function dbClock(tx: Prisma.TransactionClient): Promise<Date> {
  const rows = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
  return new Date(rows[0].now)
}
