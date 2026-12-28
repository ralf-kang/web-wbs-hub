# web-wbs-hub

정보시스템·정보화 인프라 구축 사업을 위한 **엑셀(XLGantt) 기반 협업 WBS 웹서비스**.

## 주요 기능
- **엑셀 감성 WBS 시트**: 계층 트리 접기/펼치기, 키보드 내비게이션, 셀 즉시 인라인 편집, 행 추가/들여쓰기/순서 이동
- **XLGantt `.xlsm` / `.xlsx` 완벽 호환**: `Schedule` 시트(레벨/WBS번호/계층형 작업명/계획·실적 일정/담당/산출물/가중치/진척률) + `Calendar` 휴무일 자동 임포트 및 스타일 포함 `.xlsx` 내보내기 (일반 엑셀 컬럼 매핑 Import 포함)
- **자동 롤업 & 기준선 비교**: 하위 작업 수정 시 상위 그룹 일정·근무일수·계획/실적 진척률 자동 합산, Baseline 대비 지연 일수(`+N일`) 계산
- **작업별 통합 드로어**: 스레드 코멘트(`@멘션`, 해결 체크), 레퍼런스 첨부(외부 URL + 파일 업로드), 일정 변경 이력(Audit Log + 변경 사유)
- **4가지 뷰**: 시트 뷰 · 분할 간트 차트 뷰 · 변경/논의 피드 · 레퍼런스 허브
- **실시간 동기화 & 권한**: SSE 기반 변경 브로드캐스트, 낙관적 동시성 제어, 관리자 계정 발급 + 초대 링크(`/invite/<token>`)
- **임직원(KTL 그룹웨어) 로그인**: 로그인 화면 '임직원(사번)' 탭에서 사원번호·그룹웨어 비밀번호 → Google OTP 2단계(`/api/auth/ktl/login` → `/api/auth/ktl/otp`), 첫 로그인 시 계정 자동 생성(`사번@ktl.re.kr`, 프로젝트 권한은 초대로만). 기존 '이메일' 탭 유지 — 단 **사번이 연결된 계정은 이메일 로그인 거부**(OTP 우회 차단, 응답은 틀린 비밀번호와 같음), 예외는 `ADMIN_EMAIL` 시스템 관리자 하나(하루 한도 없이 30분 3회). `AUTH_SECRET`(32바이트 이상)이 없으면 기동 실패. `KTL_AUTH_AES_KEY`가 없으면 기동은 하고 임직원 로그인만 503('현재 사용할 수 없음'). 클라이언트 IP는 소켓 주소(preload), 전달 헤더는 `TRUSTED_PROXY_CIDRS`(tls-edge, 선택·/32만)에서 온 요청만. 로그인 실패 한도(DB 버킷: 계정 30분 3회·하루 10회, IP 10분 30회, 전역 5분 100회, 그룹웨어 연결 실패 30분 10회 — IP·전역 차단은 공인 주소에만, 사설·클러스터 주소나 모르는 주소는 IP 한도 없음·전역 관측만)와 동시 처리 게이트·CSRF(Origin) 검사를 이메일 로그인에도 같은 숫자로 적용. 운영 해제 절차: [`docs/login-throttle-ops.md`](./docs/login-throttle-ops.md). 근거: 형제 프로젝트 `projects/work-library`(bf38b8d)의 `ktl.ts`·`login-throttle.ts`·`rate-limit.ts`·`login-gate.ts`·`client-ip.ts` 이식(프로토콜·암호화 동일)

## 로컬 실행 (Docker Compose, 기본 포트 3010)
```bash
cp .env.example .env
# .env에 AUTH_SECRET(32바이트 이상)·ADMIN_PASSWORD 설정, 임직원 로그인을 쓰려면 KTL_AUTH_AES_KEY (.env.example 참조)
# ADMIN_EMAIL 계정(시스템 관리자 예외)은 이메일 로그인 하루 한도가 없으므로 비밀번호는 길고 무작위로(24자 이상 무작위)
# DB 통합 테스트(선택): DATABASE_URL_TEST에 DB 이름에 'test'가 들어간 버리는 DB를 지정하고 npm run test:int (미설정이면 skip, 스키마 강제 초기화)
docker compose up -d --build
```
- 접속: `http://<server-host>:3010`
- 헬스체크: `GET /api/health`
- 버전 정보: `GET /api/version`

## vSphere Tanzu 배포 (k8s)
- 매니페스트: `k8s/app.yaml`(앱·uploads PVC·NodePort), `k8s/postgres.yaml`(전용 PostgreSQL), `k8s/kustomization.yaml`(두 파일 묶음·이미지 오버라이드 지점), Secret 키 예시는 `docs/k8s-secret.example.yaml`(값 없음, 동기화 대상 밖)
- 절차·GitOps(Argo CD)·데이터 이전 계획: [`docs/tanzu-deploy.md`](docs/tanzu-deploy.md)
- 배포 전 주의: **예외 관리자 계정(`ADMIN_EMAIL`)의 비밀번호는 길고 무작위여야 한다(예: 24자 이상 무작위)** — 이메일 로그인 하루 한도가 없다(30분 3회만).
  그룹웨어 이름은 `hostAliases`로 고정(클러스터 DNS 복구 시 제거), `TRUSTED_PROXY_CIDRS`는 tls-edge 주소 확인 전에는 비워 둔다.
