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
| `AUTH_SECRET` | app | 세션·임직원 pending 토큰 서명 키(**필수**, 32바이트 이상, 서비스 전용 — `openssl rand -base64 32`). 없거나 짧으면 기동 실패 |
| `ADMIN_EMAIL` | app | 초기 관리자 시드 이메일(사용자가 없을 때만 사용) |
| `ADMIN_NAME` | app | 초기 관리자 이름 |
| `ADMIN_PASSWORD` | app | 초기 관리자 비밀번호 |
| `KTL_AUTH_AES_KEY` | app | (**필수**) KTL 그룹웨어 임직원 로그인 AES 키. Secret에 키가 없으면 `CreateContainerConfigError`, 비어 있으면 엔트리포인트·`instrumentation.ts`가 기동 실패(코드 기본값 없음) |
| `KTL_AUTH_BASE_URL` | app | (선택) 그룹웨어 인증 API 주소. 비우면 `https://mobile.ktl.re.kr`. **클러스터에서 이 주소로 HTTPS 아웃바운드가 되어야 한다**(§5 egress 제약 — 안 되면 임직원 로그인이 전부 503) |

평문 env(비밀 아님): `TZ`, `NODE_ENV`, `PORT`, `HOSTNAME`, `COOKIE_SECURE=0`(NodePort가 HTTP라서),
`UPLOAD_DIR=/app/uploads`, `APP_VERSION`. 선택: `TRUST_PROXY`·`TRUST_PROXY_HOPS`(X-Forwarded-For를 덮어쓰는 앞단 프록시 뒤에서만 — 지금 매니페스트에는 없다).

### 로그인 관련 기동 조건(하나라도 어기면 파드가 Ready가 되지 않는다)

- `KTL_AUTH_AES_KEY` 비어 있지 않음, `AUTH_SECRET` 32바이트 이상 — `docker-entrypoint.sh`가 스키마를 건드리기 전에 검사하고 `exit 1`.
- 이미지에 `/app/peer-addr-preload.cjs`가 있거나 `TRUST_PROXY=1` — 둘 다 없으면 엔트리포인트가 `exit 1`.
  엔트리포인트가 `NODE_OPTIONS=--require /app/peer-addr-preload.cjs`를 걸므로 매니페스트에서 `command`/`args`로 엔트리포인트를 우회하지 않는다.
- 엔트리포인트 없이 띄운 경우에도 `instrumentation.ts`가 같은 비밀을 검사한다(실패하면 `/api/health`까지 500 → readiness 실패).
- 로그인 한도 해제 등 운영 절차: [`docs/login-throttle-ops.md`](./login-throttle-ops.md).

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
     --from-literal=KTL_AUTH_AES_KEY=... \
     --dry-run=client -o yaml | kubectl apply -f -
   ```
3. **Argo CD Application 등록**(§3) — 실제 이미지 주소는 여기서 `kustomize.images`로 넣는다.
   데이터 이전이 필요하면 §4 순서대로 DB만 먼저 띄운다.
4. 컨테이너 entrypoint가 매 기동 시 멱등 SQL(`prisma/pre-push.sql` — 새 unique 열 `User.employeeNo`를 먼저 만든다)과
   `prisma db push`(스키마 동기화, `--accept-data-loss` 없음), idempotent seed를 실행하므로 별도 마이그레이션 명령은 없다.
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
- **클라이언트 IP(로그인 한도)**: Service가 `NodePort` + `externalTrafficPolicy` 미지정(= `Cluster`)이라 다른 노드로 넘길 때 SNAT되어
  소켓 주소가 노드 주소로 보일 수 있다. 그러면 IP 버킷(10분 30회)과 로그인 게이트 IP당 자리(4)가 전 사용자 공용이 된다.
  배포 전 실제 소켓 주소를 확인하고(기동 로그 `[auth] 클라이언트 IP = …`, 429 발생 IP), 필요하면 `externalTrafficPolicy: Local`을 검토한다(미결정).
- **egress**: 클러스터에 인터넷 egress가 없다면 그룹웨어 인증 API(`KTL_AUTH_BASE_URL`)에 닿지 못해 임직원 로그인이 전부 503이 된다. 배포 전 파드에서 도달 여부 확인 필요.
- **배포 전 점검 — 비밀번호가 있는 기존 `@ktl.re.kr` 계정**: 임직원 첫 로그인은 같은 주소(`사번@ktl.re.kr`)의 기존 계정에
  `employeeNo`만 채워 연결하고 `passwordHash`는 **그대로 둔다**(`src/lib/ktl-user.ts`, 정책 미결정). 그래서 연결 후에도 그 계정은
  이메일·비밀번호 로그인(`/api/auth/login`)이 계속 된다 — 그룹웨어 OTP를 거치지 않는 두 번째 입구. 배포 전에 대상 계정을 확인한다:
  ```sql
  SELECT id,email FROM "User" WHERE email LIKE '%@ktl.re.kr' AND "passwordHash" IS NOT NULL;
  ```
  결과가 있으면 비밀번호를 남길지(이메일 로그인 허용) 지울지 주인이 결정한다(코드 변경 없음). 관리자가 KTL 계정의 비밀번호를 재설정해도 같은 상태가 된다.
- **롤백 주의**: 새 이미지가 한 번 뜨면 DB에 `employeeNo` 열·`rate_limit_buckets` 표가 생기고, 임직원 자동 생성 계정은 `passwordHash`가 NULL이다.
  이전 이미지의 `db push`는 이 상태를 거부해 파드가 재시작을 반복한다(2026-12-28 실측). 이전 이미지로 돌아가기 전에 DB 백업(pg_dump) 후
  다음 SQL을 먼저 실행한다(임직원 계정은 이메일 로그인이 불가능한 표시 값으로 바뀌고, 사번 연결·한도 기록은 지워진다 — 다시 새 이미지로 가면 첫 로그인 때 이메일로 재연결):
  ```sql
  BEGIN;
  UPDATE "User" SET "passwordHash" = '!ktl-only' WHERE "passwordHash" IS NULL;
  DROP TABLE IF EXISTS public.rate_limit_buckets;
  DROP INDEX IF EXISTS "User_employeeNo_key";
  ALTER TABLE "User" DROP COLUMN IF EXISTS "employeeNo";
  COMMIT;
  ```
  새 이미지로 다시 올린 뒤에는 `UPDATE "User" SET "passwordHash" = NULL WHERE "passwordHash" = '!ktl-only';`로 되돌린다.
- replicas 1 고정: SSE 브로드캐스트가 프로세스 메모리 기반이고 uploads PVC가 ReadWriteOnce다.
- 오프라인 기동: 클러스터에는 인터넷 egress가 없다. 이미지에 Prisma schema/query engine이 포함돼 있어
  `prisma db push`가 외부 다운로드 없이 동작한다.
