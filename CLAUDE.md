# CLAUDE.md — web-wbs-hub

> 공통 규칙은 상위 워크스페이스 CLAUDE.md 참조. 이 문서는 `web-wbs-hub` 특이사항만 기록한다.

## 서비스 목적 및 아키텍처
- **운영 배포**: 사내 vSphere Tanzu 쿠버네티스(`k8s/`, Argo CD GitOps) — [`docs/tanzu-deploy.md`](docs/tanzu-deploy.md). 기존 단일 서버 Docker Compose 운영은 종료.
- **로컬 실행**: Docker Compose `3010 → :3000` (전용 `postgres:16-alpine` + `wbs-hub-pgdata` + `wbs-hub-uploads`).
- **핵심 도메인**: XLGantt 5.0.0(`.xlsm`/`.xlsx`) 및 일반 엑셀 WBS를 프로젝트 단위로 관리하고, 인라인 편집 · 상위 공정 자동 롤업 · 기준선(Baseline) 지연 비교 · 작업별 스레드 코멘트 · 레퍼런스(링크/파일) 첨부 · 변경 이력(Audit Log) · 실시간 SSE 동기화를 제공한다.

## 데이터 모델 및 롤업 불변식
- **단일 진실 소스(Leaf → Summary 롤업)**: 리프 작업(`children.length === 0`)만 직접 일정/진척률을 편집하며, 상위 그룹(`isSummary = true`)의 `startDate`(MIN), `endDate`(MAX), `actualStart`, `actualEnd`, `totalDays`(근무일수), `plannedProgress`, `progress`(가중 평균)는 `recomputeProjectRollups()`(`src/lib/wbs-rollup.ts`)가 서버에서 일관되게 재계산한다.
- **동시 편집 보호**: `WbsTask.version`으로 낙관적 락을 적용한다(`expectedVersion` 불일치 시 `409 Conflict`).
- **변경 이력**: 작업 수정/생성/삭제/Import/Baseline 스냅샷마다 `TaskAuditLog`에 기록한다.

## 인증·인가 불변식
- **계정 모델**: 관리자(`ADMIN`)가 계정을 발급하거나, 프로젝트/시스템 초대 링크(`/invite/[token]`)로 참여자가 가입·합류한다.
- **초대 토큰**: 원문은 발급 응답 시 1회만 노출하고 DB에는 SHA-256 해시(`tokenHash`)만 저장한다. 사용 횟수(`usedCount`)는 조건부 `updateMany`로 원자적으로 증가시킨다.
- **세션 & 권한**: `jose` 서명 HTTP-only 쿠키(`wbs_session`). 모든 API/페이지에서 `requireUser()` / `requireProjectRole(projectId, minRole)`로 DB 기준 역할(`OWNER > EDITOR > COMMENTER > VIEWER`)을 검증한다.
- **`src/proxy.ts` (Edge)**: 공개 경로(`/`, `/login`, `/invite/*`, `/api/auth/*`, `/api/health`, `/api/version`) 외에는 세션 쿠키가 없으면 `/login`으로 리다이렉트한다.

## 개발 명령어
```bash
npm run dev        # 개발 서버
npm run typecheck  # 타입 체크
npm run lint       # ESLint
npm test           # Vitest 단위 테스트
npm run build      # Next.js 프로덕션 빌드
```
