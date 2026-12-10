'use client'

import { useState } from 'react'
import { CheckCircle2, Download, FileSpreadsheet, Upload, X } from 'lucide-react'

interface PreviewSheet {
  name: string
  rowCount: number
  sampleRows: string[][]
}

type DetectedFormat = 'XLGANTT' | 'WBS_HUB_TEMPLATE' | 'WBS_HUB_EXPORT' | 'GENERIC'

interface ExcelImportModalProps {
  projectId: string
  onClose: () => void
  onImported: () => Promise<void>
}

const FORMAT_LABELS: Record<Exclude<DetectedFormat, 'GENERIC'>, { title: string; desc: string }> = {
  XLGANTT: {
    title: 'XLGantt 표준 양식 자동 감지됨',
    desc: 'Schedule 시트(계층·WBS 번호·일정·담당·산출물·진척률)와 Calendar 휴무일을 자동 매핑합니다.',
  },
  WBS_HUB_TEMPLATE: {
    title: 'WBS Hub 표준 엑셀 양식지 감지됨',
    desc: '작성하신 WBS 번호(1, 1.1, 1.1.1)·일정·담당·진척률·휴무일을 그대로 웹에 반영합니다.',
  },
  WBS_HUB_EXPORT: {
    title: 'WBS Hub 내보내기 파일 감지됨',
    desc: '엑셀에서 수정하신 일정·진척률·상태·비고를 계층 구조 그대로 즉시 반영합니다.',
  },
}

export function ExcelImportModal({ projectId, onClose, onImported }: ExcelImportModalProps) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<{
    sheets: PreviewSheet[]
    detectedXlGantt: boolean
    detectedFormat: DetectedFormat
    detectedRowCount: number
  } | null>(null)
  const [mode, setMode] = useState<'REPLACE' | 'APPEND'>('REPLACE')
  const [saveBaseline, setSaveBaseline] = useState(true)

  // 일반 엑셀 컬럼 매핑용 상태
  const [sheetName, setSheetName] = useState('')
  const [headerRow, setHeaderRow] = useState(1)
  const [wbsCodeCol, setWbsCodeCol] = useState<number>(1)
  const [titleCol, setTitleCol] = useState<number>(2)
  const [assigneeCol, setAssigneeCol] = useState<number>(0)
  const [startDateCol, setStartDateCol] = useState<number>(0)
  const [endDateCol, setEndDateCol] = useState<number>(0)
  const [progressCol, setProgressCol] = useState<number>(0)
  const [deliverableCol, setDeliverableCol] = useState<number>(0)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function handleFileSelect(selected: File | null) {
    setFile(selected)
    setPreview(null)
    setError('')
    if (!selected) return

    setLoading(true)
    try {
      const fd = new FormData()
      fd.append('action', 'preview')
      fd.append('file', selected)
      const res = await fetch(`/api/projects/${projectId}/import`, {
        method: 'POST',
        body: fd,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '파일 미리보기 실패')
      setPreview(data.preview)
      if (data.preview.sheets.length > 0) {
        setSheetName(data.preview.sheets[0].name)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '파일을 읽을 수 없습니다.')
    } finally {
      setLoading(false)
    }
  }

  async function handleImport() {
    if (!file) return
    setLoading(true)
    setError('')
    try {
      const fd = new FormData()
      fd.append('action', 'import')
      fd.append('file', file)
      fd.append('mode', mode)
      fd.append('saveBaseline', saveBaseline ? '1' : '0')
      const isAutoFormat = preview && preview.detectedFormat !== 'GENERIC'
      if (preview && !isAutoFormat) {
        fd.append(
          'mapping',
          JSON.stringify({
            sheetName,
            headerRow,
            wbsCodeCol: wbsCodeCol || undefined,
            titleCol,
            assigneeCol: assigneeCol || undefined,
            startDateCol: startDateCol || undefined,
            endDateCol: endDateCol || undefined,
            progressCol: progressCol || undefined,
            deliverableCol: deliverableCol || undefined,
          })
        )
      }
      const res = await fetch(`/api/projects/${projectId}/import`, {
        method: 'POST',
        body: fd,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '가져오기 실패')
      await onImported()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '가져오기 실패')
    } finally {
      setLoading(false)
    }
  }

  const activeSheet = preview?.sheets.find((s) => s.name === sheetName) ?? preview?.sheets[0]
  const headerChoices = activeSheet?.sampleRows[headerRow - 1] ?? []

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4 py-6">
      <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-emerald-600" />
            <h3 className="text-base font-bold text-slate-900">엑셀 WBS 가져오기 (.xlsm / .xlsx)</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5 text-sm">
          <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs">
            <span className="text-emerald-900">
              엑셀로 먼저 작업하시려면 <strong>표준 양식지</strong>를 내려받아 작성한 뒤 업로드하세요.
            </span>
            <a
              href="/api/template"
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800 shrink-0"
            >
              <Download className="h-3 w-3" />
              양식지 받기
            </a>
          </div>

          <label className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 p-6 cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/30 transition">
            <Upload className="h-7 w-7 text-slate-400 mb-2" />
            <span className="text-sm font-semibold text-slate-700">
              {file ? file.name : '표준 양식(.xlsx), 내보낸 WBS(.xlsx) 또는 XLGantt(.xlsm) 파일을 선택하세요'}
            </span>
            <span className="text-xs text-slate-400 mt-1">최대 20MB</span>
            <input
              type="file"
              accept=".xlsx,.xlsm"
              className="hidden"
              onChange={(e) => handleFileSelect(e.target.files?.[0] ?? null)}
            />
          </label>

          {preview && preview.detectedFormat !== 'GENERIC' && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex items-start gap-2.5 text-xs text-emerald-900">
              <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <strong>
                  {FORMAT_LABELS[preview.detectedFormat].title}
                  {preview.detectedRowCount > 0 ? ` (${preview.detectedRowCount}개 행)` : ''}
                </strong>
                <p className="mt-0.5 text-emerald-700">{FORMAT_LABELS[preview.detectedFormat].desc}</p>
              </div>
            </div>
          )}

          {preview && preview.detectedFormat === 'GENERIC' && activeSheet && (
            <div className="rounded-xl border border-slate-200 p-4 space-y-3 bg-slate-50/70">
              <div className="text-xs font-bold text-slate-800">일반 엑셀 컬럼 매핑</div>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 mb-1">시트 선택</label>
                  <select
                    value={sheetName}
                    onChange={(e) => setSheetName(e.target.value)}
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5"
                  >
                    {preview.sheets.map((s) => (
                      <option key={s.name} value={s.name}>{s.name} ({s.rowCount}행)</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">헤더 행 번호</label>
                  <input
                    type="number"
                    min={1}
                    max={12}
                    value={headerRow}
                    onChange={(e) => setHeaderRow(Math.max(1, Number(e.target.value)))}
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                {[
                  { label: '작업명 *', val: titleCol, set: setTitleCol, req: true },
                  { label: 'WBS 번호', val: wbsCodeCol, set: setWbsCodeCol },
                  { label: '담당자', val: assigneeCol, set: setAssigneeCol },
                  { label: '시작일', val: startDateCol, set: setStartDateCol },
                  { label: '완료일', val: endDateCol, set: setEndDateCol },
                  { label: '진척률(%)', val: progressCol, set: setProgressCol },
                  { label: '산출물', val: deliverableCol, set: setDeliverableCol },
                ].map((f) => (
                  <div key={f.label}>
                    <label className="block text-slate-600 mb-0.5">{f.label}</label>
                    <select
                      value={f.val}
                      onChange={(e) => f.set(Number(e.target.value))}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1"
                    >
                      {!f.req && <option value={0}>(매핑 안 함)</option>}
                      {headerChoices.map((colText, idx) => (
                        <option key={idx} value={idx + 1}>
                          {idx + 1}열: {colText || '(빈 열)'}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}

          {preview && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs rounded-xl border border-slate-200 p-4">
              <div>
                <label className="block font-semibold text-slate-700 mb-1.5">반영 방식</label>
                <div className="space-y-1">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      checked={mode === 'REPLACE'}
                      onChange={() => setMode('REPLACE')}
                    />
                    기존 WBS 항목을 교체
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      checked={mode === 'APPEND'}
                      onChange={() => setMode('APPEND')}
                    />
                    기존 WBS 하단에 추가
                  </label>
                </div>
              </div>
              <div className="flex items-center">
                <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={saveBaseline}
                    onChange={(e) => setSaveBaseline(e.target.checked)}
                  />
                  가져온 일정을 기준선(Baseline)으로 함께 저장
                </label>
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700"
          >
            취소
          </button>
          <button
            type="button"
            disabled={!file || !preview || loading}
            onClick={handleImport}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {loading ? '처리 중...' : 'WBS 가져오기 실행'}
          </button>
        </div>
      </div>
    </div>
  )
}
