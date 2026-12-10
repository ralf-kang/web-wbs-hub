# vSphere Tanzu 배포 가이드 (k8s/ + GitOps)

> 이 문서는 사내 Tanzu 배포 규약(운영 repo `kang-util`의 `company-infra/tanzu.md`·`harbor-push.md`)과
> 같은 규약으로 이미 배포된 참고 앱의 구조를 따른다. 공개 저장소이므로 실제 호스트 주소·계정·비밀값은
> 적지 않는다. 호스트는 `.80`(Harbor) 같은 약칭만 쓴다.

## 1. 구성 요약

| 항목 | 값 | 근거 |
|---|---|---|
| 클러스터 | vSphere Tanzu 워크로드 TKC(쿠버네티스, `cf push`·TAS 아님) | 운영 규약 |
| 네임스페이스 | `sandbox` | 운영 규약(기존 앱과 동일) |
| 이미지 레지스트리 | 사내 Harbor `.80`, 프로젝트 `ralfkang` | 운영 규약. 노드가 `.80` CA를 신뢰 |
| imagePullSecret | `harbor-registry-secret`(네임스페이스에 미리 존재해야 함) | 운영 규약 |
| 앱 | `k8s/app.yaml` — Deployment `web-wbs-hub-app` + uploads PVC + NodePort Service | 이 저장소 |
| DB | `k8s/postgres.yaml` — 앱 전용 PostgreSQL 17 Deployment + PVC(`tanzu-storage-policy`) + ClusterIP Service | 참고 앱과 같은 방식 |
| 비밀값 | `web-wbs-hub-secret`(클러스터에서 직접 생성, Git에는 `secret.example.yaml`만) | 운영 규약: NAS 정본 → k8s Secret |
| CI | **없음.** 규약상 `.gitlab-ci.yml`을 쓰지 않는다. 이미지 빌드·push는 수동, 배포 반영은 Argo CD | 참고 앱과 동일 |

### 시크릿 키 목록 (`web-wbs-hub-secret`)

| 키 | 쓰는 곳 | 설명 |
|---|---|---|
| `POSTGRES_DB` | postgres | DB 이름 |
| `POSTGRES_USER` | postgres | DB 사용자 |
| `POSTGRES_PASSWORD` | postgres | DB 비밀번호 |
| `DATABASE_URL` | app | `postgresql://<user>:<pw>@web-wbs-hub-postgres-svc:5432/<db>` |
| `AUTH_SECRET` | app | JWT 세션 서명 키(32바이트 이상 랜덤) |
| `ADMIN_EMAIL` | app | 초기 관리자 시드 이메일(사용자가 없을 때만 사용) |
| `ADMIN_NAME` | app | 초기 관리자 이름 |
| `ADMIN_PASSWORD` | app | 초기 관리자 비밀번호 |

평문 env(비밀 아님): `TZ`, `NODE_ENV`, `PORT`, `HOSTNAME`, `COOKIE_SECURE=0`(NodePort가 HTTP라서),
`UPLOAD_DIR=/app/uploads`, `APP_VERSION`.

## 2. 최초 배포 절차 (1회 수동)

1. **이미지 빌드·push** — `.80` CA를 신뢰하는 빌드 호스트에서 원격 빌드(SSH 릴레이 방식):
   ```bash
   DOCKER_HOST=ssh://<harbor신뢰호스트> docker build -t <harbor주소>/ralfkang/web-wbs-hub:v0.1.0 .
   DOCKER_HOST=ssh://<harbor신뢰호스트> docker login <harbor주소> -u <계정> --password-stdin   # 비밀번호는 stdin으로만
   DOCKER_HOST=ssh://<harbor신뢰호스트> docker push <harbor주소>/ralfkang/web-wbs-hub:v0.1.0
   ```
2. **Secret 생성** — NAS 정본에서 필요한 키만 읽어 넣는다. 값을 화면·로그·셸 기록에 남기지 않는다.
   ```bash
   kubectl create secret generic web-wbs-hub-secret -n sandbox \
     --from-literal=POSTGRES_DB=... --from-literal=POSTGRES_USER=... \
     --from-literal=POSTGRES_PASSWORD=... --from-literal=DATABASE_URL=... \
     --from-literal=AUTH_SECRET=... --from-literal=ADMIN_EMAIL=... \
     --from-literal=ADMIN_NAME=... --from-literal=ADMIN_PASSWORD=... \
     --dry-run=client -o yaml | kubectl apply -f -
   ```
3. **이미지 주소 반영** — `k8s/app.yaml`·`k8s/postgres.yaml`의 `harbor.invalid`를 실제 Harbor 주소로 바꾼다
   (§5 "필요한 결정" 참고).
4. **DB 먼저 기동** — `kubectl apply -f k8s/postgres.yaml` 후 Ready 확인.
5. **(데이터 이전 시)** §4 절차를 앱 기동 전에 수행한다.
6. **앱 기동** — `kubectl apply -f k8s/app.yaml`. 컨테이너 entrypoint가 매 기동 시
   `prisma db push`(스키마 동기화)와 idempotent seed를 실행하므로 별도 마이그레이션 명령은 없다.
7. **검증** — 사내망에서 `http://<노드IP>:30507/api/health` → `{"status":"ok"}`.

## 3. 이후 배포 — GitOps(Argo CD)

참고 앱과 같은 방식으로 Argo CD가 `k8s/`를 자동 동기화하게 한다.

- 소스: 사내 GitLab(클러스터 내부 `gitlab` 네임스페이스) 프로젝트 `web-wbs-hub/web-wbs-hub` — 이 GitHub repo의 거울.
  로컬 remote 이름은 `tanzu-gitlab`, URL에 자격증명을 저장하지 않는다. push할 때만
  `kubectl -n gitlab port-forward svc/gitlab <port>:80`을 열고 1회용 PAT를 붙여 push한다.
- Argo CD `AppProject`/`Application` 이름 `web-wbs-hub`, destination `sandbox`, 예시:
  ```yaml
  apiVersion: argoproj.io/v1alpha1
  kind: Application
  metadata:
    name: web-wbs-hub
    namespace: <argo 네임스페이스>   # 참고 앱은 operation, 운영 문서는 argocd로 기록 — 배포 시 확인
  spec:
    project: web-wbs-hub
    source:
      repoURL: http://gitlab.gitlab.svc/web-wbs-hub/web-wbs-hub.git
      targetRevision: main
      path: k8s
      directory:
        exclude: secret.example.yaml
    destination:
      server: https://kubernetes.default.svc
      namespace: sandbox
    syncPolicy:
      automated:
        prune: true
        selfHeal: true
  ```
- 새 버전 순서: ① 이미지 빌드·push ② `k8s/app.yaml` 이미지 태그·`APP_VERSION` 수정 ③ `tanzu-gitlab`에 push
  ④ Argo 자동 Sync(빨리 보려면 `argocd.argoproj.io/refresh=hard` annotate).
- 비밀값은 계속 GitOps 밖: 새 Secret 키가 필요하면 먼저 클러스터 Secret에 키를 추가한 뒤
  `secretKeyRef`를 push한다(순서가 바뀌면 `CreateContainerConfigError`).

## 4. `.30` 운영 데이터 이전 계획 (미실행)

이전 대상은 **DB**(compose 볼륨 `wbs-hub-pgdata`, PostgreSQL 16)와 **첨부파일**(볼륨 `wbs-hub-uploads`) 두 가지다.
클러스터 DB는 17이므로 볼륨 복사가 아니라 논리 덤프로 옮긴다.

1. Secret 생성, `k8s/postgres.yaml`만 apply(앱은 아직 기동하지 않음 — 앱이 먼저 뜨면 seed가 관리자·템플릿을
   만들어 restore 시 키 충돌이 난다. Argo로 관리 중이면 앱 replicas를 0으로 두고 진행).
2. `.30`에서 쓰기 중지 공지 후 덤프:
   `docker exec web-wbs-hub-db pg_dump -U <user> -d <db> -Fc --no-owner --no-acl > wbs.dump`
3. 클러스터로 복사·복원:
   `kubectl cp wbs.dump sandbox/<postgres-pod>:/tmp/wbs.dump` →
   `kubectl exec -n sandbox <postgres-pod> -- pg_restore -U <user> -d <db> --no-owner --no-acl /tmp/wbs.dump`
4. 첨부파일: `.30`에서 uploads 볼륨을 tar로 묶고, 앱 파드 기동 후(또는 임시 파드로 PVC 마운트)
   `kubectl cp`로 `/app/uploads`에 풀고 소유권 1001 확인.
5. 앱 기동 → 행 수(프로젝트·작업·사용자) 비교, 첨부 다운로드 확인 → 확인되면 `.30` 운영 종료 결정.
6. 롤백: `.30` 컨테이너·볼륨은 이전 확인 전까지 그대로 둔다(중지만, 삭제 금지).

## 5. 필요한 결정 · 알려진 제약

- **Harbor 주소 공개 여부**: 이 저장소는 PUBLIC이라 매니페스트의 레지스트리 호스트를 `harbor.invalid`
  placeholder로 두었다. Argo CD는 GitLab 미러의 `k8s/`를 그대로 apply하므로 실제 주소가 필요하다.
  (a) 공개 repo에 실제 주소를 넣거나, (b) GitLab 미러에서만 주소를 바꾼 커밋을 유지하거나,
  (c) 클러스터 내부 DNS 이름/Kustomize 오버레이를 사내 저장소에만 두는 방법 중 결정이 필요하다.
  미러가 GitHub와 같은 내용이면 (a)와 같은 결과가 된다.
- **Harbor 없이 배포하는 경로는 규약에 없다**: 클러스터의 모든 이미지(postgres 포함)는 `.80`에서 pull한다.
- **NodePort 30507**: 운영 문서·참고 앱 기준 미사용 번호를 골랐다. 배포 전 클러스터에서 재확인한다.
- **replicas 1 고정**: SSE 브로드캐스트가 프로세스 메모리 기반이고 uploads PVC가 ReadWriteOnce다.
- **오프라인 기동**: sandbox는 인터넷 egress가 없으므로 이미지에 Prisma schema engine이 포함돼 있어야
  `prisma db push`가 동작한다(PR 검증 결과 참고).
