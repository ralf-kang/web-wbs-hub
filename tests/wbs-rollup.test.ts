import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeDelayDays,
  computePlannedProgress,
  countWorkingDays,
  recomputeWbsTree,
  type WbsNodeInput,
} from '../src/lib/wbs-rollup'

function utcDate(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`)
}

describe('wbs-rollup', () => {
  it('excludes weekends and project holidays when counting working days', () => {
    const days = countWorkingDays(utcDate('2026-12-21'), utcDate('2026-12-25'), [
      { date: '2026-12-25', name: '2026년 크리스마스' },
    ])
    assert.equal(days, 4)
  })

  it('computes planned progress based on reference date', () => {
    const start = utcDate('2026-12-07')
    const end = utcDate('2026-12-11')
    assert.equal(computePlannedProgress(start, end, [], utcDate('2026-12-06')), 0)
    assert.equal(computePlannedProgress(start, end, [], utcDate('2026-12-09')), 60)
    assert.equal(computePlannedProgress(start, end, [], utcDate('2026-12-11')), 100)
  })

  it('recomputes WBS codes, levels, summary dates, and weighted progress bottom-up', () => {
    const nodes: WbsNodeInput[] = [
      {
        id: 'p1',
        parentId: null,
        sortOrder: 0,
        title: '인프라 구축',
        startDate: null,
        endDate: null,
        baselineStart: null,
        baselineEnd: null,
        actualStart: null,
        actualEnd: null,
        totalWorkload: 0,
        weight: 1,
        progress: 0,
        status: 'TODO',
      },
      {
        id: 'c1',
        parentId: 'p1',
        sortOrder: 1,
        title: '현장 실사',
        startDate: utcDate('2026-11-23'),
        endDate: utcDate('2026-11-25'),
        baselineStart: utcDate('2026-11-23'),
        baselineEnd: utcDate('2026-11-25'),
        actualStart: utcDate('2026-11-23'),
        actualEnd: utcDate('2026-11-25'),
        totalWorkload: 6,
        weight: 1,
        progress: 100,
        status: 'DONE',
      },
      {
        id: 'c2',
        parentId: 'p1',
        sortOrder: 2,
        title: '장비 설치',
        startDate: utcDate('2026-12-08'),
        endDate: utcDate('2026-12-15'),
        baselineStart: utcDate('2026-12-08'),
        baselineEnd: utcDate('2026-12-12'),
        actualStart: null,
        actualEnd: null,
        totalWorkload: 6,
        weight: 1,
        progress: 0,
        status: 'TODO',
      },
    ]

    const res = recomputeWbsTree(nodes, [], utcDate('2026-12-09'))
    const p1 = res.get('p1')!
    const c1 = res.get('c1')!
    const c2 = res.get('c2')!

    assert.equal(p1.wbsCode, '1')
    assert.equal(p1.isSummary, true)
    assert.equal(p1.startDate?.toISOString().slice(0, 10), '2026-11-23')
    assert.equal(p1.endDate?.toISOString().slice(0, 10), '2026-12-15')
    assert.equal(p1.progress, 50)
    assert.equal(p1.status, 'DELAYED')

    assert.equal(c1.wbsCode, '1.1')
    assert.equal(c1.status, 'DONE')
    assert.equal(c2.wbsCode, '1.2')
    assert.equal(c2.status, 'DELAYED')
    assert.equal(
      computeDelayDays(c2.baselineEnd, c2.endDate, c2.progress, c2.status, utcDate('2026-12-09')),
      3
    )
  })
})
