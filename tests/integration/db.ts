/**
 * 통합 시험 공용: 실제 PostgreSQL(DATABASE_URL_TEST)에만 연결한다. 없으면 각 스위트가 skip.
 * 근거(원본): work-library bf38b8d tests/integration/{db,guard,global-setup}.ts. 차이: 이 저장소는 마이그레이션 대신 db push라
 * 초기화는 `prisma db push --force-reset`(테스트 URL 대상, 안전 가드 통과 시에만).
 * 실행: `npm run test:int` (예: DATABASE_URL_TEST=postgresql://…/wbs_test). 운영·개발 DB를 가리키면 거부한다.
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { PrismaClient } from '@prisma/client'

export const TEST_DB_URL = process.env.DATABASE_URL_TEST
export const hasTestDb = !!TEST_DB_URL
export const skipReason = hasTestDb ? false : 'DATABASE_URL_TEST 미설정 — 실제 Postgres 통합 시험 건너뜀'

/** 테스트 DB 안전 가드: DB 이름에 'test'가 있어야 하고, DATABASE_URL과 같으면 거부. */
export function assertSafeTestDatabaseUrl(url: string, appUrl?: string): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error('DATABASE_URL_TEST 형식 오류')
  }
  const db = u.pathname.replace(/^\//, '')
  if (!/test/i.test(db)) throw new Error(`테스트 DB 이름에 'test'가 없음: ${db}`)
  if (appUrl && appUrl === url) throw new Error('DATABASE_URL_TEST가 DATABASE_URL과 같음')
}

let prepared = false
/** 스키마를 테스트 DB에 새로 만든다(프로세스당 1회). */
export function prepareTestDb(): void {
  if (prepared || !TEST_DB_URL) return
  assertSafeTestDatabaseUrl(TEST_DB_URL, process.env.DATABASE_URL)
  const root = path.resolve(__dirname, '..', '..', '..')
  execFileSync(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), 'db', 'push', '--force-reset', '--skip-generate', '--accept-data-loss'], {
    cwd: root,
    stdio: 'ignore',
    env: { ...process.env, DATABASE_URL: TEST_DB_URL },
  })
  prepared = true
}

let client: PrismaClient | undefined
export function getTestPrisma(): PrismaClient {
  if (!TEST_DB_URL) throw new Error('DATABASE_URL_TEST 미설정')
  assertSafeTestDatabaseUrl(TEST_DB_URL, process.env.DATABASE_URL)
  // 커넥션 풀 대기 60초(기본 10초): 부하로 DB가 느릴 때 시험 대상과 무관한 P2024가 섞이지 않게(4차 리뷰 2).
  client ??= new PrismaClient({ datasources: { db: { url: withParam(TEST_DB_URL, 'pool_timeout=60') } } })
  return client
}

function withParam(url: string, param: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${param}`
}

/**
 * 풀 크기를 정한 별도 클라이언트(앱과 같은 "한 풀을 나눠 쓰는" 조건). pool_timeout은 extra에 없으면 60초
 * (커넥션 대기 초과 자체를 보는 시험 6은 '&pool_timeout=1'을 넘긴다).
 */
export function pooled(limit: number, extra = ''): PrismaClient {
  assertSafeTestDatabaseUrl(TEST_DB_URL!, process.env.DATABASE_URL)
  const timeout = /pool_timeout=/.test(extra) ? '' : '&pool_timeout=60'
  return new PrismaClient({ datasources: { db: { url: `${withParam(TEST_DB_URL!, `connection_limit=${limit}`)}${extra}${timeout}` } } })
}

export async function truncateAll(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
  if (rows.length === 0) return
  const list = rows.map((r) => `"public"."${r.tablename.replace(/"/g, '""')}"`).join(', ')
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`)
}
