# vSphere Tanzu 배포 가이드 (k8s/ + kustomize + Argo CD)

> 사내 Tanzu 배포 규약(별도 비공개 운영 저장소에 기록)을 따른다. 이 저장소는 공개 저장소이므로
> 호스트 주소·레지스트리 주소·계정·비밀값·사내 포트 배정 현황은 적지 않는다.

## 1. 구성 요약

| 항목 | 값 |
|---|---|
| 클러스터 | vSphere Tanzu 워크로드 클러스터(쿠버네티스, `cf push`·TAS 아님) |
| 네임스페이스 | `sandbox` |
| 이미지 | 사내 Harbor 레지스트리. 매니페스트에는 placeholder `harbor.invalid/...`만 두고 실제 주소는 Argo CD Application에서 오버라이드(§3) |
| imagePullSecret | `harbor-registry-secret`(대상 네임스페이스에 미리 존재해야 함) |
| 매니페스트 | `k8s/kustomization.yaml`이 `k8s/postgres.yaml`·`k8s/app.yaml`을 묶는다 |
| 앱 | Deployment `web-wbs-hub-app` + uploads PVC + NodePort Service(`30508`) |
| DB | 앱 전용 PostgreSQL 17 Deployment + PVC(`tanzu-storage-policy`) + ClusterIP Service |
| 비밀값 | `web-wbs-hub-secret` — 클러스터에서 직접 생성. 저장소에는 키 목록 예시(`docs/k8s-secret.example.yaml`)만 둔다 |
| CI | 없음. 이미지 빌드·push는 수동, 배포 반영은 Argo CD 자동 동기화 |

### 시크릿 키 목록 (`web-wbs-hub-secret`)

| 키 | 쓰는 곳 | 설명 |
|---|---|---|
| `POSTGRES_DB` | postgres | DB 이름 |
| `POSTGRES_USER` | postgres | DB 사용자 |
| `POSTGRES_PASSWORD` | postgres | DB 비밀번호 |
| `DATABASE_URL` | app | `postgresql://<user>:<password>@web-wbs-hub-postgres-svc:5432/<db>` |
| `AUTH_SECRET` | app | JWT 세션 서명 키(32바이트 이상 랜덤) |
| `ADMIN_EMAIL` | app | 초기 관리자 시드 이메일(사용자가 없을 때만 사용) |
| `ADMIN_NAME` | app | 초기 관리자 이름 |
| `ADMIN_PASSWORD` | app | 초기 관리자 비밀번호 |

평문 env(비밀 아님): `TZ`, `NODE_ENV`, `PORT`, `HOSTNAME`, `COOKIE_SECURE=0`(NodePort가 HTTP라서),
`UPLOAD_DIR=/app/uploads`, `APP_VERSION`.

### Secret 예시 파일을 `k8s/` 밖에 두는 이유

Argo CD는 `k8s/`를 prune+selfHeal로 동기화한다. placeholder 값이 든 Secret 예시가 동기화 대상에 들어가면
**실제 Secret을 placeholder로 덮어쓴다.** 그래서 예시는 `docs/k8s-secret.example.yaml`에 두고,
`k8s/kustomization.yaml`의 `resources`에도 넣지 않는다. (kustomize 소스에서는 Application의
`directory.exclude`를 함께 쓸 수 없으므로 — Argo CD는 소스 유형을 하나만 허용 — 경로 분리로 제외를 보장한다.)

## 2. 최초 배포 절차 (1회 수동)

1. **이미지 빌드·push** — 사내 레지스트리 CA를 신뢰하는 빌드 호스트에서:
   ```bash
   DOCKER_HOST=ssh://<빌드호스트> docker build -t <registry>/<project>/web-wbs-hub:v0.1.0 .
   DOCKER_HOST=ssh://<빌드호스트> docker login <registry> -u <계정> --password-stdin   # 비밀번호는 stdin으로만
   DOCKER_HOST=ssh://<빌드호스트> docker push <registry>/<project>/web-wbs-hub:v0.1.0
   ```
2. **Secret 생성** — 사내 비밀값 정본에서 필요한 키만 읽어 넣는다. 값을 화면·로그·셸 기록에 남기지 않는다.
   ```bash
   kubectl create secret generic web-wbs-hub-secret -n sandbox \
     --from-literal=POSTGRES_DB=... --from-literal=POSTGRES_USER=... \
     --from-literal=POSTGRES_PASSWORD=... --from-literal=DATABASE_URL=... \
     --from-literal=AUTH_SECRET=... --from-literal=ADMIN_EMAIL=... \
     --from-literal=ADMIN_NAME=... --from-literal=ADMIN_PASSWORD=... \
     --dry-run=client -o yaml | kubectl apply -f -
   ```
3. **Argo CD Application 등록**(§3) — 실제 이미지 주소는 여기서 `kustomize.images`로 넣는다.
   데이터 이전이 필요하면 §4 순서대로 DB만 먼저 띄운다.
4. 컨테이너 entrypoint가 매 기동 시 `prisma db push`(스키마 동기화)와 idempotent seed를 실행하므로
   별도 마이그레이션 명령은 없다.
5. **검증** — 사내망에서 `http://<노드주소>:30508/api/health` → `{"status":"ok"}`.

## 3. GitOps(Argo CD) — 이미지 주소는 Application에서 오버라이드

- 소스: 사내 GitLab(클러스터 내부 전용)의 이 저장소 거울. 로컬 remote 이름은 `tanzu-gitlab`,
  URL에 자격증명을 저장하지 않고 push 때만 1회용 토큰을 쓴다.
- Application은 **사내 비공개 쪽**에서 관리한다(공개 저장소에는 두지 않는다). 예시:
  ```yaml
  apiVersion: argoproj.io/v1alpha1
  kind: Application
  metadata:
    name: web-wbs-hub
    namespace: <argocd 네임스페이스>
  spec:
    project: web-wbs-hub
    source:
      repoURL: <사내 GitLab의 web-wbs-hub 저장소 URL>
      targetRevision: HEAD
      path: k8s
      kustomize:
        images:
        - harbor.invalid/web-wbs-hub=<registry>/<project>/web-wbs-hub:v0.1.0
        - harbor.invalid/postgres=<registry>/<project>/postgres:17-alpine
    destination:
      server: https://kubernetes.default.svc
      namespace: sandbox
    syncPolicy:
      automated:
        prune: true
        selfHeal: true
  ```
  `spec.source.directory`(include/exclude)는 넣지 않는다 — `k8s/kustomization.yaml`이 있으므로 kustomize 소스다.
- 새 버전 순서: ① 이미지 빌드·push ② `k8s/app.yaml`의 `APP_VERSION`과 `k8s/kustomization.yaml` 기본 태그 수정
  ③ 사내 Application의 `kustomize.images` 태그 수정 ④ 사내 GitLab 거울에 push ⑤ Argo 자동 Sync
  (빨리 보려면 `argocd.argoproj.io/refresh=hard` annotate).
- 비밀값은 계속 GitOps 밖: 새 Secret 키가 필요하면 먼저 클러스터 Secret에 키를 추가한 뒤
  `secretKeyRef`를 push한다(순서가 바뀌면 `CreateContainerConfigError`).

## 4. 기존 Docker Compose 운영 데이터 이전 계획 (미실행)

이전 대상은 **DB**(compose 볼륨 `wbs-hub-pgdata`, PostgreSQL 16)와 **첨부파일**(볼륨 `wbs-hub-uploads`) 두 가지다.
클러스터 DB는 17이므로 볼륨 복사가 아니라 논리 덤프로 옮긴다.

1. Secret 생성 후 DB만 기동한다. 앱이 먼저 뜨면 seed가 관리자·템플릿을 만들어 restore 시 키 충돌이 나므로,
   앱 Deployment는 replicas 0으로 두거나 Application 등록 전에 `kubectl apply -f k8s/postgres.yaml`만 수행한다.
2. 기존 서버에서 쓰기 중지 공지 후 덤프:
   `docker exec web-wbs-hub-db pg_dump -U <user> -d <db> -Fc --no-owner --no-acl > wbs.dump`
3. 클러스터로 복사·복원:
   `kubectl cp wbs.dump sandbox/<postgres-pod>:/tmp/wbs.dump` →
   `kubectl exec -n sandbox <postgres-pod> -- pg_restore -U <user> -d <db> --no-owner --no-acl /tmp/wbs.dump`
4. 첨부파일: 기존 uploads 볼륨을 tar로 묶고, 앱 파드(또는 PVC를 마운트한 임시 파드)의 `/app/uploads`에
   `kubectl cp`로 풀고 소유권 1001 확인.
5. 앱 기동 → 행 수(프로젝트·작업·사용자) 비교, 첨부 다운로드 확인 → 확인되면 기존 운영 종료 결정.
6. 롤백: 기존 컨테이너·볼륨은 이전 확인 전까지 그대로 둔다(중지만, 삭제 금지).

## 5. 알려진 제약

- Harbor 없이 배포하는 경로는 규약에 없다: 클러스터의 모든 이미지(postgres 포함)는 사내 레지스트리에서 pull한다.
- NodePort `30508`: 배포 전 클러스터에서 미사용 여부를 다시 확인한다.
- replicas 1 고정: SSE 브로드캐스트가 프로세스 메모리 기반이고 uploads PVC가 ReadWriteOnce다.
- 오프라인 기동: 클러스터에는 인터넷 egress가 없다. 이미지에 Prisma schema/query engine이 포함돼 있어
  `prisma db push`가 외부 다운로드 없이 동작한다.
