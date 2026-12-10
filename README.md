# web-wbs-hub

정보시스템·정보화 인프라 구축 사업을 위한 **엑셀(XLGantt) 기반 협업 WBS 웹서비스** (`.30:3010`).

## 주요 기능
- **엑셀 감성 WBS 시트**: 계층 트리 접기/펼치기, 키보드 내비게이션, 셀 즉시 인라인 편집, 행 추가/들여쓰기/순서 이동
- **XLGantt `.xlsm` / `.xlsx` 완벽 호환**: `Schedule` 시트(레벨/WBS번호/계층형 작업명/계획·실적 일정/담당/산출물/가중치/진척률) + `Calendar` 휴무일 자동 임포트 및 스타일 포함 `.xlsx` 내보내기 (일반 엑셀 컬럼 매핑 Import 포함)
- **자동 롤업 & 기준선 비교**: 하위 작업 수정 시 상위 그룹 일정·근무일수·계획/실적 진척률 자동 합산, Baseline 대비 지연 일수(`+N일`) 계산
- **작업별 통합 드로어**: 스레드 코멘트(`@멘션`, 해결 체크), 레퍼런스 첨부(외부 URL + 파일 업로드), 일정 변경 이력(Audit Log + 변경 사유)
- **4가지 뷰**: 시트 뷰 · 분할 간트 차트 뷰 · 변경/논의 피드 · 레퍼런스 허브
- **실시간 동기화 & 권한**: SSE 기반 변경 브로드캐스트, 낙관적 동시성 제어, 관리자 계정 발급 + 초대 링크(`/invite/<token>`)

## 실행 (Docker Compose, `.30:3010`)
```bash
cp .env.example .env
# .env에 AUTH_SECRET 및 ADMIN_PASSWORD 설정
docker compose up -d --build
```
- 접속: `http://<server-host>:3010`
- 헬스체크: `GET /api/health`
- 버전 정보: `GET /api/version`

## vSphere Tanzu 배포 (k8s)
- 매니페스트: `k8s/app.yaml`(앱·uploads PVC·NodePort), `k8s/postgres.yaml`(전용 PostgreSQL), `k8s/kustomization.yaml`(두 파일 묶음·이미지 오버라이드 지점), Secret 키 예시는 `docs/k8s-secret.example.yaml`(값 없음, 동기화 대상 밖)
- 절차·GitOps(Argo CD)·데이터 이전 계획: [`docs/tanzu-deploy.md`](docs/tanzu-deploy.md)
