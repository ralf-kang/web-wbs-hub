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
- **임직원 KTL 로그인**: 사번+그룹웨어 비밀번호 → Google OTP 2단계(`src/lib/ktl.ts` 원본 이식, 처리 순서는 `src/lib/auth-handlers.ts`: CSRF → 키 없으면 503 → 입력 검사 → IP 판정 → 실패 한도 선예약(`login-throttle.ts`) → 그룹웨어 호출 → 3분류). pending 쿠키 `wbs_pending`(path `/api/auth`, 5분, `AUTH_SECRET` 서명) → 성공 시 기존 `wbs_session` 발급. 사용자 해석(`src/lib/ktl-user.ts`): `User.employeeNo` → `사번@ktl.re.kr` 이메일 연결 → 자동 생성(`passwordHash` null = 이메일 로그인·비밀번호 변경 불가, 프로젝트 역할 자동 부여 없음). `AUTH_SECRET`(32바이트 이상) 없으면 기동 실패(`docker-entrypoint.sh`·`src/instrumentation.ts`, 코드 기본값 없음). `KTL_AUTH_AES_KEY`는 없으면 경고만 — 임직원 라우트 503·탭에 '현재 사용할 수 없음'(2026-12-28 결정 E). 이메일 로그인(`/api/auth/login`)도 같은 한도(scope `password`)·고정 거절 문구, **사번 연결 계정은 이메일 로그인 거부**(예외: `systemRole ADMIN` + `ADMIN_EMAIL` 계정, 그 주소는 하루 한도 없이 30분 3회). 한도 해제: `docs/login-throttle-ops.md`. 클라이언트 IP는 소켓 preload(`scripts/peer-addr-preload.cjs`, 엔트리포인트가 `NODE_OPTIONS`로 주입) — 주소 기준 한도(IP 버킷·IP당 자리·전역 차단)는 공인 주소에만 — 사설·클러스터 대역이거나 모르면 IP 버킷·IP당 자리 없음, 전역은 관측만(503 없음, 판정은 `src/lib/ip-class.ts`). 전달 헤더는 소켓 상대가 `TRUSTED_PROXY_CIDRS`(선택, /32·/128만)일 때만 그 주소로 다시 판정, 헤더가 없으면 프록시 주소로 판정. `resolveKtlUser`는 ADMIN·`ADMIN_EMAIL` 계정에 사번을 연결·로그인시키지 않음(비활성 계정과 같은 403) — 세션 직전 마지막 단계는 USER·활성·사번 조건부 `updateMany`(원자적 확인). IP 정규화는 `canonicalIp`(`src/lib/cidr.ts`) 하나, 신뢰 프록시의 해석 불가 헤더는 프록시 주소로 한도 적용. 그룹웨어 연결 실패 원인 로그: `src/lib/ktl-diag.ts`(`ktl.ts`에는 `// [wbs-diag]` 표시 줄만 추가).
- **스키마 변경은 추가만**: 새 unique 열은 `prisma/pre-push.sql`(엔트리포인트가 `db push` 전에 실행)로 먼저 만든다 — `--accept-data-loss` 금지. 롤백 절차는 `docs/tanzu-deploy.md`. 근거: `projects/work-library/src/lib/auth/ktl.ts`(프로토콜·암호화·성공 판정 동일 유지 — `// [wbs-diag]` 표시 줄 외 임의 수정 금지, 해시 시험이 고정).
- **`src/proxy.ts` (Edge)**: 공개 경로(`/`, `/login`, `/invite/*`, `/api/auth/*`, `/api/health`, `/api/version`) 외에는 세션 쿠키가 없으면 `/login`으로 리다이렉트한다.

## 개발 명령어
```bash
npm run dev        # 개발 서버
npm run typecheck  # 타입 체크
npm run lint       # ESLint
npm test           # node:test 단위 테스트(DB 불필요)
npm run test:int   # DB 통합 테스트(DATABASE_URL_TEST, DB 이름에 'test' 필수, 미설정이면 skip, 스키마 강제 초기화)
npm run build      # Next.js 프로덕션 빌드
```
