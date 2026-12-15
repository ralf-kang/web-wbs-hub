---
slug: web-wbs-hub
created: 2026-12-09
status: active
---

# web-wbs-hub

## 한 줄 요약
정보시스템·정보화 인프라 구축 사업의 엑셀(XLGantt) 기반 WBS를 웹에서 즉시 조회·인라인 수정·코멘트·레퍼런스 첨부·간트 비교할 수 있는 협업 웹서비스 (`.30:3010`)

## 정본 위치
- `projects/web-wbs-hub/`

## 외부 산출물 (slug prefix 필수)
| 경로 | 용도 | 갱신일 |
|------|------|--------|
| (없음) | — | — |

## 연동 모듈 / 외부 시스템
- XLGantt 5.0.0 `.xlsm`/`.xlsx` 양식 임포트·익스포트

## 실행/배포
- 운영: 사내 vSphere Tanzu 쿠버네티스(`k8s/`, Argo CD GitOps) — `docs/tanzu-deploy.md`
- 로컬: `docker compose up -d --build` (외부 `3010` → 내부 `3000`, 전용 `postgres:16-alpine`)
