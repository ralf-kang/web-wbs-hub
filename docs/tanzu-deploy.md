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
| `ADMIN_EMAIL` | app | 초기 관리자 시드 이메일(사용자가 없을 때만 사용). 그리고 **시스템 관리자 예외** 판정(아래 §1 로그인 정책) |
| `ADMIN_NAME` | app | 초기 관리자 이름 |
| `ADMIN_PASSWORD` | app | 초기 관리자 비밀번호. **예외 관리자 계정의 비밀번호는 길고 무작위여야 한다(24자 이상 무작위)** — 이메일 로그인 하루 한도가 없다 |
| `KTL_AUTH_AES_KEY` | app | (선택, `optional: true`) KTL 그룹웨어 임직원 로그인 AES 키(코드 기본값 없음). 없으면 파드는 정상 기동(경고 로그)하고 임직원 로그인만 503, 화면 임직원 탭은 '현재 사용할 수 없음' |
| `KTL_AUTH_BASE_URL` | app | (선택) 그룹웨어 인증 API 주소. 비우면 `https://mobile.ktl.re.kr`. 클러스터 DNS가 이 이름을 풀지 못해 매니페스트 `hostAliases`로 고정했다(§5) |

평문 env(비밀 아님): `TZ`, `NODE_ENV`, `PORT`, `HOSTNAME`, `COOKIE_SECURE=0`(http :30508도 받으므로 끈 채 유지 — 결정 D),
`UPLOAD_DIR=/app/uploads`, `APP_VERSION`. 선택(지금 매니페스트에는 없음, 주석만): `TRUSTED_PROXY_CIDRS` — 아래 클라이언트 주소 절.
`TRUST_PROXY=1`은 켜지 않는다(NodePort 직접 요청의 X-Forwarded-For까지 믿게 된다).

### 로그인 관련 기동 조건

- **기동 실패 조건은 `AUTH_SECRET`(32바이트 이상) 하나뿐** — `docker-entrypoint.sh`가 스키마를 건드리기 전에 검사하고 `exit 1`,
  엔트리포인트 없이 띄워도 `instrumentation.ts`가 검사한다(실패하면 `/api/health`까지 500 → readiness 실패).
- `KTL_AUTH_AES_KEY` 없음 → 경고 로그만(결정 E). 임직원 로그인 라우트 503 + 안내 문구, 한도 예약·그룹웨어 호출 없음.
- 소켓 주소 preload(`/app/peer-addr-preload.cjs`, 이미지에 포함) 없음 → 경고 로그만(결정 B). 주소를 모르는 것으로 보고 주소 기준 한도(IP 버킷·IP당 자리·전역 차단)를 끈다 — 사번·이메일 한도만.
  엔트리포인트가 `NODE_OPTIONS=--require /app/peer-addr-preload.cjs`를 걸므로 매니페스트에서 `command`/`args`로 엔트리포인트를 우회하지 않는다.
- 로그인 한도 해제 등 운영 절차: [`docs/login-throttle-ops.md`](./login-throttle-ops.md).

### 로그인 정책(2026-12-28 총괄 결정)

- **OTP 우회 차단**: 사번이 연결된 계정(`employeeNo` 있음)은 이메일·비밀번호 로그인(`/api/auth/login`)을 거부한다. 응답은 틀린 비밀번호와
  같다(같은 401 문구·bcrypt 비교 1회·한도 계수). 화면 이메일 탭에는 '사번이 있는 임직원은 임직원 탭' 안내가 고정으로 있다.
- **시스템 관리자 예외 하나**: `systemRole = ADMIN`이면서 email이 `ADMIN_EMAIL`(정규화 비교)과 같은 계정은 사번이 있어도 이메일 로그인 허용.
  이 주소의 이메일 로그인은 **하루 한도(10회)를 빼고 롤링 30분 3회만** 적용한다(남이 일부러 틀려 관리자를 하루 종일 잠그는 것 방지).
  예외 판정은 그룹웨어·DB 조회 전에 **입력 이메일 = `ADMIN_EMAIL`**로만 한다(계정 존재 여부가 드러나지 않음). 실제 ADMIN 여부는 인증 단계에서 확인.
  대신 그 주소에 대한 대입 상한이 하루 최대 144회(30분 3회 × 48)로 늘어나므로 **관리자 비밀번호는 24자 이상 무작위**로 둔다.
  잠금 해제 SQL: `docs/login-throttle-ops.md` '비상 절차'.

### 클라이언트 주소 — 기본 안전(2026-12-28 3차 결정)

설정 없이 동작한다. 판정은 `src/lib/ip-class.ts`(대역 목록) · `src/lib/client-ip.ts`(주소·판정 방식) · `src/lib/login-throttle.ts`(적용).

| 판정된 주소 | IP 버킷(10분 30회) | 게이트 IP당 자리(4) | 전역 5분 100회 | 사번·이메일 한도 · 전역 동시 처리 게이트(DB 2·그룹웨어 8·대기열) |
|---|---|---|---|---|
| 공인 주소 | 적용 | 적용 | `:global`에 세고 거절에 씀 | 그대로 |
| 사설·클러스터 주소 | 없음(행이 생기지 않음) | 없음 | **관측용 키 `:global-observe`에만 셈(아무도 거절 안 함)** | 그대로 |
| 모름(preload 없음 등) | 없음 | 없음 | `:global-observe`에만 셈 | 그대로 |

- 사설·클러스터 대역: `10/8` · `172.16/12` · `192.168/16` · `127/8` · `169.254/16` · `100.64/10` · `0/8` · `::1` · `::` · `fc00::/7` · `fe80::/10`,
  그리고 이들의 IPv4-mapped 표기(`::ffff:10.0.0.1`, `::ffff:a00:1` 등 — IPv4로 바꿔 판정). 임직원(ktl)·OTP·이메일(password) 세 경로 모두 같다.
- 이유: `externalTrafficPolicy: Cluster`(SNAT)와 tls-edge 때문에 사용자 여럿이 노드·게이트웨이·tls-edge 주소 하나로 보일 수 있다.
  그 주소에 IP·전역 차단을 걸면 한 사람이 틀린 비밀번호를 반복해 전사 로그인을 막을 수 있다. 사설 주소에서 오는 대입은 사번·이메일 한도
  (계정당 30분 3회·하루 10회)와 동시 처리 게이트가 막는다.
- 원본(work-library) 헤어핀 NAT `192.168.0.1` 5배 규칙은 지웠다 — 사설 대역이라 위 규칙에서 원래부터 IP 한도를 받지 않는다.

**`TRUSTED_PROXY_CIDRS`(선택, 기본 비어 있음 = 전달 헤더를 전혀 쓰지 않음)**

- 소켓 상대가 이 목록 안이면 `X-Forwarded-For`의 **가장 오른쪽 값**(없거나 이상하면 `X-Real-IP`)을 사용자 주소로 보고 위 표 판정을 **그 주소로 다시** 한다
  (공인이면 IP·전역 한도 적용, 사내 사용자처럼 사설이면 끔).
- **신뢰 프록시가 전달 헤더를 보내지 않으면 프록시 주소 자체로 판정한다.** tls-edge 주소는 사설이므로 주소 기준 한도는 꺼지고 사번·이메일 한도만 남는다
  (로그 `source=trusted-proxy-noheader`).
- **신뢰 프록시가 전달 헤더를 보냈는데 값을 해석할 수 없으면**(`08.8.8.8`, `1.2.3.256`, 쓰레기 값 등) 면제하지 않는다: 프록시 주소를 키로
  IP 버킷·IP당 자리·전역 차단을 **켠다**(로그 `source=trusted-proxy-badheader ipLimits=on`, 4차 결정 a). XFF를 덮어쓰는 tls-edge에서는 생기지 않는 경로다.
- **주소 정규화는 하나**(`src/lib/cidr.ts` `canonicalIp`, 4차 결정 a): IPv4-mapped 표기(`::ffff:8.8.8.8`, `::ffff:0808:0808`, `0:0:0:0:0:ffff:808:808`)는
  IPv4(`8.8.8.8`)로, IPv6는 소문자 압축 표기(`2001:DB8:0:0:0:0:0:1` → `2001:db8::1`)로 바꾼 뒤 공인 판정·IP 버킷 키·게이트 키·로그에 같은 값을 쓴다.
  앞자리 0(`08.8.8.8`)·범위를 넘는 옥텟(`1.2.3.256`)은 주소로 보지 않는다.
- 값은 **tls-edge 주소를 하나씩 `/32`(IPv6는 `/128`)로만** 넣는다(쉼표 구분). 대역 값은 동작은 하지만 기동 시 경고 로그를 남긴다.
  IPv4 /8·IPv6 /32보다 넓은 값, IPv4-mapped 범위(`::ffff:0:0/96`) 전체를 덮는 IPv6 표기(`::/32` 등), 잘못된 값은 무시하고 경고한다.
  노드·Pod 대역을 넣으면 안 된다 — http(`:30508`) 직접 요청도 SNAT로 그 대역에서 온 것처럼 보여 XFF로 공인 주소를 사칭할 수 있다.
- **설정 전 확인 — tls-edge nginx의 X-Forwarded-For 처리**: 설정 파일에서 `proxy_set_header X-Forwarded-For $remote_addr;`(덮어쓰기)인지
  `$proxy_add_x_forwarded_for`(클라이언트가 보낸 값 뒤에 덧붙이기)인지 확인한다. 덮어쓰기·덧붙이기 모두 가장 오른쪽 값은 edge가 본 주소라 안전하다.
  edge가 XFF를 **그대로 넘기면**(설정 없음·`$http_x_forwarded_for`) 가장 오른쪽 값을 공격자가 정해 IP 한도를 피하거나 남의 공인 주소를 잠글 수 있으므로
  설정하지 않는다. `X-Real-IP`도 `$remote_addr`로 덮어쓰는지 함께 본다(XFF가 없을 때만 쓰임). 확인 결과(파일 경로·해당 줄)를 운영 기록에 남긴다.
- `TRUST_PROXY=1`은 켜지 않는다(모든 요청의 XFF를 믿는 모드 — NodePort 직접 요청도 사칭 가능).

**관측(429 로그)**: 한도 초과·혼잡으로 429를 줄 때 서버 로그에 한 줄을 남긴다(사번·이메일·비밀값 없음).
```
[auth] 429 throttled scope=password source=socket-private ip=10.244.1.1 ipLimits=off
```
`kind`는 `throttled`(한도 초과)·`busy`(동시 처리 혼잡), `scope`는 `ktl`·`otp`·`password`, `source`는 판정 방식이다:
`socket-public`·`socket-private`(소켓 주소, 전달 헤더 무시) · `socket-unknown`(주소 모름) · `trusted-proxy-xff`(신뢰 프록시의 전달 헤더 값) ·
`trusted-proxy-noheader`(신뢰 프록시인데 헤더 없음 → 프록시 주소, 한도 꺼짐) · `trusted-proxy-badheader`(헤더 값을 해석할 수 없음 → 프록시 주소, 한도 켬). `ipLimits=on`이면 그 주소에 IP·전역 한도가 걸린다.
(`TRUST_PROXY=1` 모드 전용 `proxy-xff`·`proxy-noheader`도 있으나 이 배치에서는 켜지 않는다.)

### 두 입구와 쿠키(결정 C·D)

- 동일 출처 검사(`src/lib/request-guard.ts`)는 Origin(없으면 Referer)의 `host:port`와 요청 `Host`를 비교한다. http(`:30508`)와
  https(`:31508`, tls-edge가 Host를 그대로 넘김) 모두 통과한다(`tests/auth-ktl.test.ts` 결정 C).
- `COOKIE_SECURE=0` 유지. 임직원 로그인 화면이 http로 열리면 https 주소 사용을 권하는 안내 한 줄만 표시한다(강제 리다이렉트 없음).

### Secret 예시 파일을 `k8s/` 밖에 두는 이유

Argo CD는 `k8s/`를 prune+selfHeal로 동기화한다. placeholder 값이 든 Secret 예시가 동기화 대상에 들어가면
**실제 Secret을 placeholder로 덮어쓴다.** 그래서 예시는 `docs/k8s-secret.example.yaml`에 두고,
`k8s/kustomization.yaml`의 `resources`에도 넣지 않는다. (kustomize 소스에서는 Application의
`directory.exclude`를 함께 쓸 수 없으므로 — Argo CD는 소스 유형을 하나만 허용 — 경로 분리로 제외를 보장한다.)

## 2. 최초 배포 절차 (1회 수동)

> **로그인 기능(PR #3) 첫 배포 순서** — 아래 1~5의 일반 절차에 이 순서를 겹쳐 따른다.
>
> 0. **배포 전 읽기 점검**(§5 '배포 전 점검' SQL) — 운영 DB에서 `@ktl.re.kr` 계정 전부와 ADMIN 계정 전부, 개수를 본다. 정리 대상이 있으면 먼저 정리.
> 1. **Secret 준비** — `AUTH_SECRET`(32바이트 이상)·DB·관리자 키. `KTL_AUTH_AES_KEY`는 **아직 넣지 않는다**(⑤에서 추가).
> 2. **배포** — 파드 기동 확인(`/api/health`). 임직원 탭은 '현재 사용할 수 없음', 이메일 로그인은 동작.
> 3. **접속 주소 관측** — http·https 각각 아래 '접속 주소 관측 절차'. 사설 주소로 보이면 IP 키가 생기지 않는 것이 정상.
> 4. **tls-edge 확인** — nginx가 X-Forwarded-For를 덮어쓰는지(§1 '클라이언트 주소') 보고 `TRUSTED_PROXY_CIDRS`를 쓸지 결정한다.
>    쓰기로 하면 ③에서 본 tls-edge 주소를 `/32`로 넣고 재시작한 뒤 ③을 https로 한 번 더 한다(`source=trusted-proxy-xff`, 사용자 주소가 보여야 함).
> 5. **KTL 키 추가 후 재시작** — Secret에 `KTL_AUTH_AES_KEY`를 추가하고 `kubectl rollout restart deployment/web-wbs-hub-app -n sandbox`.
> 6. **임직원 로그인·그룹웨어 TLS 확인** — 실제 임직원 한 명이 사번→OTP까지 로그인. 실패하면 로그 `[ktl] 그룹웨어 연결 실패 cause=…`(§5)로 원인 확인.
>
> 관리자 잠금 해제 SQL은 `docs/login-throttle-ops.md` '비상 절차' — 예외 관리자 계정은 30분 3회 실패로 반복해서 잠길 수 있다(총괄 수용).

**접속 주소 관측 절차(③)** — 클러스터 안에서 사용자 주소가 어떻게 보이는지 본다.

1. http(`http://<노드주소>:30508/login`)와 https(`https://<tls-edge 주소>:31508/login`)에서 각각 **없는 이메일**(예: `observe-http@invalid.example`,
   `observe-https@invalid.example`)과 아무 비밀번호로 이메일 로그인을 **한 번씩** 틀린다.
2. DB에서 주소 기준 키만 읽는다(식별자 키는 읽지 않는다 — 이메일이 들어 있다):
   ```sql
   SELECT key, window_start, count FROM rate_limit_buckets
    WHERE key LIKE 'login-fail:%:ip:%' OR key LIKE 'login-fail:%:global%'
    ORDER BY updated_at DESC LIMIT 20;
   ```
   - `login-fail:password:ip:<주소>` 행이 생겼으면 그 요청은 **공인 주소**로 판정됐다(주소가 보인다).
   - 공인 주소면 `login-fail:password:global`도 1 는다.
   - IP 행이 없고 `login-fail:password:global-observe` count만 1 늘었으면 **사설·클러스터 주소이거나 모르는 주소**로 판정됐다(IP 한도 없음, 전역은 관측만).
3. 로그로 확인: 4번 더 틀려 같은 이메일을 계정 한도(30분 3회)에 걸면 429와 함께 `[auth] 429 throttled scope=password source=… ip=…` 줄이 남는다
   (`kubectl logs -n sandbox deploy/web-wbs-hub-app | grep '\[auth\] 429'`). `source`·`ip`로 판정 방식과 주소를 본다.
4. 관측용 행 정리(선택 — 일부러 만든 일회용 행이라 해제 절차의 `UPDATE … SET count = 0` 원칙 대신 정확한 키로 지운다. 그대로 두어도 이틀 뒤 앱이 정리): `DELETE FROM rate_limit_buckets WHERE key IN ('login-fail:password:id:observe-http@invalid.example', 'login-fail:password:id-day:observe-http@invalid.example', 'login-fail:password:id:observe-https@invalid.example', 'login-fail:password:id-day:observe-https@invalid.example');`

1. **이미지 빌드·push** — 사내 레지스트리 CA를 신뢰하는 빌드 호스트에서:
   ```bash
   DOCKER_HOST=ssh://<빌드호스트> docker build -t <registry>/<project>/web-wbs-hub:v0.1.0 .
   DOCKER_HOST=ssh://<빌드호스트> docker login <registry> -u <계정> --password-stdin   # 비밀번호는 stdin으로만
   DOCKER_HOST=ssh://<빌드호스트> docker push <registry>/<project>/web-wbs-hub:v0.1.0
   ```
2. **Secret 생성** — 사내 비밀값 정본에서 필요한 키만 읽어 넣는다. 값을 화면·로그·셸 기록에 남기지 않는다.
   (로그인 기능 첫 배포는 위 순서대로 `KTL_AUTH_AES_KEY` 줄을 빼고 만들었다가 ⑤에서 추가한다.)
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
- **클라이언트 IP(로그인 한도)**: Service가 `NodePort` + `externalTrafficPolicy: Cluster`라 다른 노드로 넘길 때 SNAT되어
  소켓 주소가 노드 주소(사설)로 보일 수 있다. 사설·클러스터 주소에는 IP 버킷·IP당 자리·전역 차단을 걸지 않으므로(§1 '클라이언트 주소')
  공용 주소 하나를 한 사람이 채워 전사 로그인을 막는 일은 없다. 그 대신 사설 주소에서 오는 대입은 사번·이메일 한도와 동시 처리 게이트만 막는다.
- **그룹웨어 이름 해석(결정 A)**: sandbox 파드에서 `mobile.ktl.re.kr` DNS 조회가 실패하고 `203.243.174.57:443` TCP 연결은 된다(2026-12-28 확인).
  그래서 `k8s/app.yaml` Deployment에 `hostAliases`(203.243.174.57 → mobile.ktl.re.kr)를 넣었다. **TLS 인증서 검증은 그대로**다(끄는 설정 없음).
  주의: **그룹웨어 IP가 바뀌면 연결이 깨진다**(임직원 로그인 503, 서버 로그 `[ktl] 그룹웨어 연결 실패 cause=connect|timeout|tls`).
  **클러스터 DNS가 고쳐지면 이 `hostAliases`를 지운다.**
- **그룹웨어 연결 실패 로그(결정 F)**: 사용자에게는 모두 503 일시 오류(실패 횟수 미차감, 사번당 30분 10회 연결 실패 상한).
  서버 로그에 원인을 한 줄 남긴다: `[ktl] 그룹웨어 연결 실패 cause=dns|tls|timeout|connect|http|parse endpoint=… [status=…] [code=…]` — 사번·비밀값 없음.
- **배포 전 점검(읽기만) — 기존 `@ktl.re.kr` 계정과 ADMIN 계정**: 임직원 첫 로그인은 같은 주소(`사번@ktl.re.kr`)의 기존 계정에
  `employeeNo`만 채워 연결한다(`src/lib/ktl-user.ts`). 배포 전에 운영 DB에서 비밀번호 유무와 관계없이 모두 본다:
  ```sql
  -- ① @ktl.re.kr 계정 전부(비밀번호 유무·사번 연결·관리자 여부)
  SELECT id, email, name, "systemRole", "isActive", "employeeNo" IS NOT NULL AS linked,
         "passwordHash" IS NOT NULL AS has_password, "createdAt"
    FROM "User" WHERE lower(email) LIKE '%@ktl.re.kr' ORDER BY "createdAt";
  SELECT count(*) AS ktl_accounts FROM "User" WHERE lower(email) LIKE '%@ktl.re.kr';
  -- ② ADMIN 계정 전부
  SELECT id, email, name, "isActive", "employeeNo" IS NOT NULL AS linked, "createdAt"
    FROM "User" WHERE "systemRole" = 'ADMIN' ORDER BY "createdAt";
  SELECT count(*) AS admin_accounts FROM "User" WHERE "systemRole" = 'ADMIN';
  ```
  (`employeeNo` 열이 아직 없는 첫 배포 전 DB에서는 `"employeeNo" IS NOT NULL AS linked,`를 빼고 실행한다.)
  - **남이 선점한 `사번@ktl.re.kr` 계정은 배포 전에 정리한다.** 이 PR 전에는 초대 링크 신규 가입으로 아무나 `*@ktl.re.kr` 주소의 계정을
    만들 수 있었다(이 PR에서 막음 — `src/app/api/invites/[token]/route.ts`). 그런 계정이 남아 있으면 진짜 직원의 첫 임직원 로그인이
    그 계정에 연결되어, 선점자가 받아 둔 **프로젝트 역할을 그대로 물려받고**, 선점자가 이미 가진 **세션도 그 계정으로 계속 유효**하다.
    본인이 만든 계정인지 확인되지 않으면 삭제하거나(프로젝트 역할 포함) 주소를 바꿔 연결 대상에서 뺀다.
  - 남은 비밀번호: 사번이 연결된 계정은 이메일 로그인이 거부되므로(OTP 우회 차단, §1 로그인 정책) 비밀번호는 쓰이지 않지만,
    연결 **전**(그 직원이 아직 임직원 로그인을 한 번도 하지 않은 동안)에는 이메일 로그인이 된다. 막으려면 주인 결정에 따라
    비밀번호를 지우거나(`passwordHash = NULL`) 사번을 미리 채운다.
  - ADMIN 계정과 `ADMIN_EMAIL` 계정은 임직원 로그인으로 연결·로그인되지 않는다(사번·이메일 어느 쪽으로 찾아도 비활성 계정과 같은 403).
    관리자가 임직원 로그인도 써야 하면 관리자용과 별개의 일반 계정을 쓴다.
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
- **ADMIN 승격과 기존 세션**: 이미 로그인한 사용자를 ADMIN으로 승격하면 기존 세션이 만료(7일) 때까지 관리자 권한으로 유효하다.
  권한을 요청마다 DB에서 읽는 설계의 귀결이다. 후속 후보: 승격 시 세션 무효화(`docs/login-throttle-ops.md` §7).
- replicas 1 고정: SSE 브로드캐스트가 프로세스 메모리 기반이고 uploads PVC가 ReadWriteOnce다.
- 오프라인 기동: 클러스터의 일반 인터넷 egress는 기대하지 않는다(그룹웨어 203.243.174.57:443 TCP 연결은 2026-12-28 확인됨, DNS는 안 됨 — 결정 A). 이미지에 Prisma schema/query engine이 포함돼 있어
  `prisma db push`가 외부 다운로드 없이 동작한다.
