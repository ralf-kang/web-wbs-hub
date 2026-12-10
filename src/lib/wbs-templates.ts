export interface TemplateTaskSeed {
  key: string
  parentKey: string | null
  title: string
  offsetStartDays: number
  durationDays: number
  assigneeName?: string
  deliverable?: string
  weight?: number
}

function addDays(base: Date, offset: number): Date {
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()))
  d.setUTCDate(d.getUTCDate() + offset)
  return d
}

export const INFRA_TEMPLATE: TemplateTaskSeed[] = [
  { key: '1', parentKey: null, title: '사업관리 및 착수', offsetStartDays: 0, durationDays: 10 },
  { key: '1.1', parentKey: '1', title: '착수계 제출 및 착수보고회', offsetStartDays: 0, durationDays: 5, assigneeName: 'PM', deliverable: '착수보고서' },
  { key: '1.2', parentKey: '1', title: '사업수행계획서 수립', offsetStartDays: 3, durationDays: 7, assigneeName: 'PM', deliverable: '사업수행계획서' },

  { key: '2', parentKey: null, title: '현황 조사 및 설계', offsetStartDays: 7, durationDays: 14 },
  { key: '2.1', parentKey: '2', title: '본원/분원 현장 실사', offsetStartDays: 7, durationDays: 7, assigneeName: '인프라담당', deliverable: '현장실사보고서' },
  { key: '2.2', parentKey: '2', title: '네트워크·IP·보안 구성 설계', offsetStartDays: 12, durationDays: 9, assigneeName: '네트워크PL', deliverable: '상세설계서' },

  { key: '3', parentKey: null, title: '장비/SW 도입 및 구축', offsetStartDays: 21, durationDays: 21 },
  { key: '3.1', parentKey: '3', title: 'H/W 및 S/W 납품 검수', offsetStartDays: 21, durationDays: 7, assigneeName: '구축팀', deliverable: '납품검수조서' },
  { key: '3.2', parentKey: '3', title: '랙 실장·선로 포설 및 초기 설정', offsetStartDays: 28, durationDays: 10, assigneeName: '구축팀', deliverable: '설치확인서' },
  { key: '3.3', parentKey: '3', title: '관제(NMS)/보안 연동 설정', offsetStartDays: 35, durationDays: 7, assigneeName: '보안담당', deliverable: '연동설정서' },

  { key: '4', parentKey: null, title: '시험 운영 및 완료', offsetStartDays: 42, durationDays: 14 },
  { key: '4.1', parentKey: '4', title: '단위/통합/장애대응 테스트', offsetStartDays: 42, durationDays: 7, assigneeName: 'QA/구축팀', deliverable: '시험결과서' },
  { key: '4.2', parentKey: '4', title: '운영자 교육 및 완료계 제출', offsetStartDays: 49, durationDays: 7, assigneeName: 'PM', deliverable: '완료보고서' },
]

export const SI_TEMPLATE: TemplateTaskSeed[] = [
  { key: '1', parentKey: null, title: '착수 및 사업관리', offsetStartDays: 0, durationDays: 7 },
  { key: '1.1', parentKey: '1', title: '사업수행계획 수립 및 착수보고', offsetStartDays: 0, durationDays: 7, assigneeName: 'PM', deliverable: '사업수행계획서' },

  { key: '2', parentKey: null, title: '요구사항 분석', offsetStartDays: 7, durationDays: 14 },
  { key: '2.1', parentKey: '2', title: '현행 업무/시스템 분석', offsetStartDays: 7, durationDays: 7, assigneeName: '분석PL', deliverable: '현황분석서' },
  { key: '2.2', parentKey: '2', title: '요구사항 정의 및 추적표 작성', offsetStartDays: 12, durationDays: 9, assigneeName: '분석PL', deliverable: '요구사항정의서' },

  { key: '3', parentKey: null, title: '아키텍처 및 상세 설계', offsetStartDays: 21, durationDays: 14 },
  { key: '3.1', parentKey: '3', title: 'UI/UX 화면 및 메뉴 설계', offsetStartDays: 21, durationDays: 10, assigneeName: 'UI설계자', deliverable: '화면설계서' },
  { key: '3.2', parentKey: '3', title: 'DB 모델링 및 인터페이스 설계', offsetStartDays: 24, durationDays: 11, assigneeName: '아키텍트', deliverable: 'ERD/인터페이스설계서' },

  { key: '4', parentKey: null, title: '개발 및 단위테스트', offsetStartDays: 35, durationDays: 28 },
  { key: '4.1', parentKey: '4', title: '백엔드 API 및 배치 개발', offsetStartDays: 35, durationDays: 21, assigneeName: '백엔드팀', deliverable: '프로그램소스' },
  { key: '4.2', parentKey: '4', title: '프런트엔드 화면 구현', offsetStartDays: 38, durationDays: 21, assigneeName: '프런트팀', deliverable: '단위테스트결과서' },

  { key: '5', parentKey: null, title: '통합테스트 및 이행/안정화', offsetStartDays: 63, durationDays: 14 },
  { key: '5.1', parentKey: '5', title: '통합·사용자 인수 테스트(UAT)', offsetStartDays: 63, durationDays: 7, assigneeName: 'QA/발주처', deliverable: '통합테스트결과서' },
  { key: '5.2', parentKey: '5', title: '운영 이관·교육 및 완료 보고', offsetStartDays: 70, durationDays: 7, assigneeName: 'PM', deliverable: '최종완료보고서' },
]

export function buildTemplateDates(seed: TemplateTaskSeed, baseDate: Date): { startDate: Date; endDate: Date } {
  const startDate = addDays(baseDate, seed.offsetStartDays)
  const endDate = addDays(baseDate, seed.offsetStartDays + Math.max(1, seed.durationDays) - 1)
  return { startDate, endDate }
}
