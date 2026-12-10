import fs from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  exportWbsToXlsx,
  generateWbsTemplateXlsx,
  parseWbsWorkbook,
  previewWorkbook,
} from '../src/lib/xlgantt-excel'
import { recomputeWbsTree } from '../src/lib/wbs-rollup'

// 실제 XLGantt 샘플은 저장소에 포함하지 않는다. 경로를 WBS_SAMPLE_XLSM 환경변수로 지정하면 테스트가 실행된다.
const SAMPLE_XLSM = process.env.WBS_SAMPLE_XLSM || ''

describe('xlgantt-excel', () => {
  it('parses the real XLGantt 5.0.0 .xlsm sample with Schedule hierarchy and Calendar holidays', async () => {
    if (!SAMPLE_XLSM || !fs.existsSync(SAMPLE_XLSM)) {
      return
    }
    const buf = fs.readFileSync(SAMPLE_XLSM)
    const preview = await previewWorkbook(buf)
    assert.equal(preview.detectedXlGantt, true)

    const parsed = await parseWbsWorkbook(buf)
    assert.equal(parsed.format, 'XLGANTT')
    assert.ok(parsed.projectTitle)
    assert.equal(parsed.rows.length, 96)
    assert.equal(parsed.holidays.some((h) => h.date === '2026-12-25'), true)

    const root1 = parsed.rows[0]
    assert.equal(root1.wbsCode, '1')
    assert.equal(root1.title, '무선랜 인프라 구축')
    assert.equal(root1.isSummary, true)

    const leaf = parsed.rows.find((r) => r.wbsCode === '1.1.1.1')
    assert.equal(leaf?.title, '진주 본원 실사')
    assert.equal(leaf?.assigneeName, '강순식, 김동원')
    assert.equal(leaf?.deliverable, '실사보고서')
    assert.equal(leaf?.progress, 100)

    const computed = recomputeWbsTree(
      parsed.rows.map((r) => ({
        id: r.tempId,
        parentId: r.parentTempId,
        sortOrder: r.sortOrder,
        title: r.title,
        startDate: r.startDate,
        endDate: r.endDate,
        baselineStart: r.startDate,
        baselineEnd: r.endDate,
        actualStart: r.actualStart,
        actualEnd: r.actualEnd,
        totalWorkload: r.totalWorkload,
        weight: r.weight,
        progress: r.progress,
        status: r.progress >= 100 ? 'DONE' : r.progress > 0 ? 'IN_PROGRESS' : 'TODO',
      })),
      parsed.holidays
    )
    assert.equal(computed.size, 96)
  })

  it('exports WBS tasks, comments, and references to a valid .xlsx workbook', async () => {
    const buffer = await exportWbsToXlsx({
      projectName: '테스트 통합망 구축',
      projectCode: 'KTPM-01',
      tasks: [
        {
          wbsCode: '1',
          wbsLevel: 1,
          isSummary: true,
          title: '무선랜 인프라 구축',
          note: null,
          assigneeName: null,
          deliverable: null,
          status: 'IN_PROGRESS',
          baselineStart: new Date('2026-12-01T00:00:00Z'),
          baselineEnd: new Date('2026-12-10T00:00:00Z'),
          startDate: new Date('2026-12-01T00:00:00Z'),
          endDate: new Date('2026-12-12T00:00:00Z'),
          actualStart: null,
          actualEnd: null,
          totalDays: 10,
          totalWorkload: 20,
          weight: 1,
          plannedProgress: 50,
          progress: 40,
          commentCount: 1,
          referenceCount: 1,
        },
      ],
      comments: [
        {
          wbsCode: '1',
          taskTitle: '무선랜 인프라 구축',
          authorName: '홍길동',
          body: '일정 2일 순연 협의 완료',
          isResolved: false,
          createdAt: new Date('2026-12-09T01:00:00Z'),
        },
      ],
      references: [
        {
          wbsCode: '1',
          taskTitle: '무선랜 인프라 구축',
          tag: '설계서',
          type: 'LINK',
          title: '무선랜 상세설계서',
          target: 'https://wiki.example.local/wlan',
          createdByName: '홍길동',
          createdAt: new Date('2026-12-09T01:00:00Z'),
        },
      ],
    })

    assert.ok(buffer.byteLength > 2000)
    const preview = await previewWorkbook(buffer)
    assert.deepEqual(
      preview.sheets.map((s) => s.name),
      ['Schedule', 'Comments', 'References']
    )
    assert.equal(preview.detectedFormat, 'WBS_HUB_EXPORT')

    const reparsed = await parseWbsWorkbook(buffer)
    assert.equal(reparsed.format, 'WBS_HUB_EXPORT')
    assert.equal(reparsed.rows.length, 1)
    assert.equal(reparsed.rows[0].title, '무선랜 인프라 구축')
  })

  it('generates standard template .xlsx and roundtrips it as WBS_HUB_TEMPLATE', async () => {
    const templateBuf = await generateWbsTemplateXlsx()
    assert.ok(templateBuf.byteLength > 2000)

    const preview = await previewWorkbook(templateBuf)
    assert.equal(preview.detectedFormat, 'WBS_HUB_TEMPLATE')
    assert.equal(preview.detectedRowCount, 8)

    const parsed = await parseWbsWorkbook(templateBuf)
    assert.equal(parsed.format, 'WBS_HUB_TEMPLATE')
    assert.equal(parsed.rows.length, 8)
    assert.equal(parsed.holidays.some((h) => h.date === '2026-12-25'), true)

    const child = parsed.rows.find((r) => r.wbsCode === '2.1.1')
    assert.equal(child?.title, '본원 현장 실사')
    assert.equal(child?.wbsLevel, 3)
    const parent21 = parsed.rows.find((r) => r.wbsCode === '2.1')
    assert.equal(child?.parentTempId, parent21?.tempId)
  })
})
