/**
 * DB 없이 로그인 한도(src/lib/login-throttle.ts)를 돌리는 가짜 Prisma.
 * 근거(원본): work-library bf38b8d tests/unauth-exposure.test.ts의 fakePrisma — node:test용으로 옮김.
 *  - rate_limit_buckets 동작(createMany skipDuplicates·update increment·updateMany decrement·deleteMany·findUnique)
 *  - pg_try_advisory_xact_lock 흉내(쥐고 있으면 false, 기다리지 않음), clock_timestamp 흉내(knobs.clock)
 */
import { randomBytes } from 'node:crypto'

export type Bucket = Map<string, number>

export function createFakeDb() {
  const buckets: Bucket = new Map()
  const heldLocks = new Set<string>()
  const knobs = { clock: null as null | (() => Date), failOnKey: null as null | RegExp }
  const bkey = (key: string, windowStart: Date) => `${key}|${windowStart.toISOString()}`

  const bucketApi = {
    createMany: async ({ data }: { data: { key: string; windowStart: Date }[] }) => {
      for (const d of data) if (!buckets.has(bkey(d.key, d.windowStart))) buckets.set(bkey(d.key, d.windowStart), 0)
      return { count: 1 }
    },
    update: async ({ where }: { where: { key_windowStart: { key: string; windowStart: Date } } }) => {
      const { key, windowStart } = where.key_windowStart
      if (knobs.failOnKey?.test(key)) throw new Error('db down')
      const k = bkey(key, windowStart)
      const c = (buckets.get(k) ?? 0) + 1
      buckets.set(k, c)
      return { count: c }
    },
    updateMany: async ({ where }: { where: { key: string; windowStart: Date } }) => {
      const k = bkey(where.key, where.windowStart)
      const c = buckets.get(k) ?? 0
      if (c <= 0) return { count: 0 }
      buckets.set(k, c - 1)
      return { count: 1 }
    },
    deleteMany: async ({ where }: { where: { key?: string; windowStart: Date | { lt: Date }; count?: { lte: number } } }) => {
      let n = 0
      for (const [k, c] of [...buckets]) {
        const key = k.slice(0, k.lastIndexOf('|'))
        const ws = new Date(k.slice(k.lastIndexOf('|') + 1))
        const w = where.windowStart
        const hit = w instanceof Date ? where.key === key && ws.getTime() === w.getTime() && c <= (where.count?.lte ?? Infinity) : ws < w.lt
        if (hit) {
          buckets.delete(k)
          n++
        }
      }
      return { count: n }
    },
    findUnique: async ({ where }: { where: { key_windowStart: { key: string; windowStart: Date } } }) => {
      const k = bkey(where.key_windowStart.key, where.key_windowStart.windowStart)
      return buckets.has(k) ? { count: buckets.get(k)! } : null
    },
  }

  const db = {
    rateLimitBucket: bucketApi,
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const held: string[] = []
      const tx = {
        rateLimitBucket: bucketApi,
        async $executeRaw(s: TemplateStringsArray) {
          if (s.join('?').includes('SET LOCAL')) return 0
          throw new Error('예상하지 못한 $executeRaw')
        },
        async $queryRaw(s: TemplateStringsArray, name?: string) {
          if (s.join('?').includes('pg_try_advisory_xact_lock')) {
            if (heldLocks.has(name!)) return [{ locked: false }]
            heldLocks.add(name!)
            held.push(name!)
            return [{ locked: true }]
          }
          return [{ now: knobs.clock ? knobs.clock() : new Date() }]
        },
      }
      try {
        return await fn(tx)
      } finally {
        for (const n of held) heldLocks.delete(n)
      }
    },
  }

  /** key로 시작하는 버킷의 count 합계 */
  const sum = (prefix: string) => [...buckets].filter(([k]) => k.startsWith(prefix)).reduce((s, [, c]) => s + c, 0)
  const reset = () => {
    buckets.clear()
    heldLocks.clear()
    knobs.clock = null
    knobs.failOnKey = null
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { db: db as any, buckets, heldLocks, knobs, sum, reset }
}

/** 실행 중 생성한 32바이트 이상 서명 키(저장소에 고정 자리표시자를 두지 않는다). */
export function ensureTestAuthSecret(): void {
  if (!process.env.AUTH_SECRET || Buffer.byteLength(process.env.AUTH_SECRET) < 32) {
    process.env.AUTH_SECRET = randomBytes(32).toString('base64')
  }
}

export function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
