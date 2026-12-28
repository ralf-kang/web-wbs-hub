# 로그인 실패 한도 — 운영 절차(잠금 해제 SQL)

> 근거: 기준 문서 `work-log/login-standard-3506-2026-12-28.md` §4·§6.3-14, 원본 work-library `docs/OPERATOR-HANDOVER.md` §13(bf38b8d).
> 코드: `src/lib/login-throttle.ts`(규칙·키), `src/lib/rate-limit.ts`(저장), `src/lib/ip-class.ts`(공인·사설 주소 판정).
> **관리 화면 해제 기능은 없다.** 한도는 DB(`public.rate_limit_buckets`)에 저장되므로 **파드를 재시작해도 풀리지 않는다.** 아래 SQL로만 푼다.

## 1. 언제 잠기나

| 경로 | 한도(실패만 셈) | 버킷 키(`rate_limit_buckets.key`) |
|---|---|---|
| 임직원 사번·비밀번호(그룹웨어) | 사번당 **임의의 30분 구간 3회**, 하루 10회 | `'login-fail:ktl:id:'` · `'login-fail:ktl:id-day:'` + 사번 |
| 임직원 Google OTP | 사번당 10분 5회, 하루 20회(초과하면 pending 쿠키도 지워 1단계부터 다시) | `'login-fail:otp:id:'` · `'login-fail:otp:id-day:'` + 사번 |
| 이메일·비밀번호 | 이메일당 임의의 30분 구간 3회, 하루 10회 | `'login-fail:password:id:'` · `'login-fail:password:id-day:'` + 이메일 |
| 이메일·비밀번호 — **`ADMIN_EMAIL` 주소만** | 임의의 30분 구간 3회(**하루 한도 없음**, 2026-12-28 결정) | `'login-fail:password:id:'` + 관리자 이메일(`id-day` 행은 생기지 않음) |
| 전사(사번·비밀번호 전체) | **공인 주소에서 온** 실패 5분 100회 → 공인 주소의 요청만 막힘(인스턴스당 동시 경합으로 최대 8회 더). 사설·클러스터·모르는 주소의 실패는 관측용 별도 키에만 세고 아무도 막지 않음 | `'login-fail:ktl:global'`(차단용) · `'login-fail:ktl:global-observe'`(관측용, 해제 불필요) |
| 전사(이메일 로그인 전체) | 공인 주소 실패 5분 100회 → 공인 주소의 이메일 로그인 막힘(사설·모르는 주소는 관측용 키에만) | `'login-fail:password:global'` · `'login-fail:password:global-observe'`(관측용) |
| 클라이언트 IP별 | **공인 주소만** IP당 10분 30회 실패. 사설·클러스터 주소(RFC1918·127/8·169.254/16·100.64/10·::1·fc00::/7·fe80::/10, IPv4-mapped 포함)와 모르는 주소는 IP 한도 없음(행이 생기지 않음) | `'login-fail:ktl:ip:'` · `'login-fail:otp:ip:'` · `'login-fail:password:ip:'` + IP |
| 그룹웨어 연결 실패 | 사번당 30분 10회 `unreachable` → 그 사번 막힘(실패 횟수와 별개) | `'login-unreach:ktl:id:'` · `'login-unreach:otp:id:'` (· `'login-unreach:password:id:'` — 이메일 경로는 외부 호출이 없어 실제로는 생기지 않음) |

- 사번·이메일은 입력값을 NFKC 정규화 → 앞뒤 **모든 공백** 제거 → 소문자 → 앞 128자로 바꿔 키로 쓴다(예: ` AB12 ` → `ab12`).
- 30분 한도는 **직전 30분 창의 실패도 합산**한다(창은 매시 00분·30분 시작) → 3회 실패 후 **최대 60분** 막힐 수 있다.
- 하루 한도는 고정 창으로 **매일 KST 09:00(UTC 00:00)** 초기화.
- 막힌 사용자 화면: 「로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.」(HTTP 429).
- 「로그인 요청이 몰려 있습니다…」(HTTP 429)는 **잠금이 아니라 혼잡**(같은 식별자 동시 요청·동시 처리 상한·DB 커넥션 대기 초과)이다. DB에 남는 것이 없으니 해제할 것도 없다.
- 그룹웨어 장애(5xx·4xx·HTML·빈 본문·타임아웃)는 실패로 세지 않고 503 「인증 서버에 연결할 수 없습니다」. 대신 연결 실패 상한(사번당 30분 10회)에 센다.
- 막힌 요청은 그룹웨어에 닿지 않고 횟수도 늘지 않으므로 **기다리면 풀린다.** 해제는 기다릴 수 없을 때만.

## 2. 실행 위치와 접속(Tanzu sandbox)

- 대상: 네임스페이스 `sandbox`의 Postgres 파드(`deploy/web-wbs-hub-postgres`) → DB·계정은 Secret `web-wbs-hub-secret`의 `POSTGRES_DB`·`POSTGRES_USER`(값은 여기 적지 않는다) → 테이블 **`public.rate_limit_buckets`**(컬럼 `key` text, `window_start` timestamp(3) UTC, `count` integer, `updated_at` timestamp(3)).
- 파드 안의 `psql`은 컨테이너 env(`POSTGRES_USER`·`POSTGRES_DB`)를 그대로 쓴다. 비밀번호를 명령줄에 쓰지 않는다. SQL은 **stdin으로** 넘긴다(`psql -c`는 `:'변수'`를 치환하지 않는다).
  ```sh
  wbs_psql() { kubectl exec -i -n sandbox deploy/web-wbs-hub-postgres -- sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 "$@"' sh "$@"; }
  ```
- (구 Docker Compose 배치라면 `docker exec -i web-wbs-hub-db psql -U <user> -d <db> -v ON_ERROR_STOP=1`.)

## 3. 해제 SQL

**`DELETE`가 아니라 `UPDATE … SET count = 0`** 을 쓴다(행이 남고 `updated_at`에 해제 시각이 흔적으로 남는다. 0인 행은 앱이 이틀 뒤 정리). 모든 예시는 `key`를 **정확히 일치(`IN`/`=`)** 로 지정한다. 조건절 없이 또는 `LIKE '%'`로 쓰지 않는다.

**① 특정 사번 하나**(사번·비밀번호 + OTP, 30분·하루·연결 실패 모두). 먼저 `\gset`으로 앱과 같은 규칙의 키(`tid`)를 만든다(`btrim()`은 스페이스만 지우므로 쓰지 않는다):
```sh
cat <<'SQL' | wbs_psql -v id='<사번>' -f -
SELECT left(lower(regexp_replace(normalize(:'id', NFKC), '^[[:space:]]+|[[:space:]]+$', '', 'g')), 128) AS tid \gset
BEGIN;
SELECT key, window_start, count FROM public.rate_limit_buckets
 WHERE key IN ('login-fail:ktl:id:' || :'tid', 'login-fail:ktl:id-day:' || :'tid', 'login-unreach:ktl:id:' || :'tid',
               'login-fail:otp:id:' || :'tid', 'login-fail:otp:id-day:' || :'tid', 'login-unreach:otp:id:' || :'tid')
   AND count > 0;
UPDATE public.rate_limit_buckets
   SET count = 0, updated_at = (now() AT TIME ZONE 'UTC')
 WHERE key IN ('login-fail:ktl:id:' || :'tid', 'login-fail:ktl:id-day:' || :'tid', 'login-unreach:ktl:id:' || :'tid',
               'login-fail:otp:id:' || :'tid', 'login-fail:otp:id-day:' || :'tid', 'login-unreach:otp:id:' || :'tid')
   AND count > 0;
COMMIT;
SQL
```

**② 특정 이메일 하나**(이메일·비밀번호 로그인). 키 규칙은 ①과 같다(`-v id='<이메일>'`):
```sh
cat <<'SQL' | wbs_psql -v id='<이메일>' -f -
SELECT left(lower(regexp_replace(normalize(:'id', NFKC), '^[[:space:]]+|[[:space:]]+$', '', 'g')), 128) AS tid \gset
BEGIN;
SELECT key, window_start, count FROM public.rate_limit_buckets
 WHERE key IN ('login-fail:password:id:' || :'tid', 'login-fail:password:id-day:' || :'tid', 'login-unreach:password:id:' || :'tid')
   AND count > 0;
UPDATE public.rate_limit_buckets
   SET count = 0, updated_at = (now() AT TIME ZONE 'UTC')
 WHERE key IN ('login-fail:password:id:' || :'tid', 'login-fail:password:id-day:' || :'tid', 'login-unreach:password:id:' || :'tid')
   AND count > 0;
COMMIT;
SQL
```

**③ 전사 한도(전역 버킷)** — 장애나 대량 시도로 전원이 막혔을 때. 필요한 키만 남긴다:
```sh
cat <<'SQL' | wbs_psql -f -
BEGIN;
SELECT key, window_start, count FROM public.rate_limit_buckets
 WHERE key IN ('login-fail:ktl:global', 'login-fail:password:global') AND count > 0;
UPDATE public.rate_limit_buckets
   SET count = 0, updated_at = (now() AT TIME ZONE 'UTC')
 WHERE key IN ('login-fail:ktl:global', 'login-fail:password:global') AND count > 0;
COMMIT;
SQL
```
전역을 풀어도 개별 사번·이메일 잠금은 그대로다(필요하면 ①·②를 함께).

**④ 특정 클라이언트 IP**(여러 사람이 한 주소를 쓰다 막혔을 때). IP는 로그의 소켓 주소 그대로(IPv4 `1.2.3.4`, IPv6 소문자):
```sh
cat <<'SQL' | wbs_psql -v ip='<IP>' -f -
BEGIN;
SELECT key, window_start, count FROM public.rate_limit_buckets
 WHERE key IN ('login-fail:ktl:ip:' || lower(:'ip'), 'login-fail:otp:ip:' || lower(:'ip'), 'login-fail:password:ip:' || lower(:'ip'))
   AND count > 0;
UPDATE public.rate_limit_buckets
   SET count = 0, updated_at = (now() AT TIME ZONE 'UTC')
 WHERE key IN ('login-fail:ktl:ip:' || lower(:'ip'), 'login-fail:otp:ip:' || lower(:'ip'), 'login-fail:password:ip:' || lower(:'ip'))
   AND count > 0;
COMMIT;
SQL
```

### 비상 절차: 관리자 이메일 로그인 잠금 해제 SQL

시스템 관리자(`ADMIN_EMAIL`, `systemRole = ADMIN`)가 이메일 로그인에서 429로 막혔고 다른 관리자 입구가 없을 때.
관리자 주소는 하루 한도가 없으므로 **막히는 것은 30분 롤링 3회뿐**이다(최대 60분 기다리면 풀린다). 기다릴 수 없을 때만 쓴다.

1. **본인 확인**(전화·대면)을 먼저 한다. 반복해서 잠긴다면 누군가 관리자 주소로 대입 중이다 — 풀기 전에 비밀번호를 24자 이상 무작위로 바꿀 것을 검토한다.
2. 아래 SQL은 ②와 같은 키 규칙으로 **관리자 이메일 하나의 이메일 로그인 버킷만** 0으로 만든다(`-v id='<ADMIN_EMAIL 값>'`). 결과에 행이 없으면 잠긴 것이 아니다
   (전역 `login-fail:password:global`이나 IP 버킷이 원인이면 ③·④).
```sh
cat <<'SQL' | wbs_psql -v id='<ADMIN_EMAIL 값>' -f -
SELECT left(lower(regexp_replace(normalize(:'id', NFKC), '^[[:space:]]+|[[:space:]]+$', '', 'g')), 128) AS tid \gset
-- 대상이 실제 시스템 관리자 계정인지 먼저 확인(행 1개, systemRole = ADMIN, isActive = true여야 한다)
SELECT id, email, "systemRole", "isActive", ("employeeNo" IS NOT NULL) AS linked FROM "User" WHERE lower(email) = :'tid';
BEGIN;
SELECT key, window_start, count FROM public.rate_limit_buckets
 WHERE key IN ('login-fail:password:id:' || :'tid', 'login-fail:password:id-day:' || :'tid') AND count > 0;
UPDATE public.rate_limit_buckets
   SET count = 0, updated_at = (now() AT TIME ZONE 'UTC')
 WHERE key IN ('login-fail:password:id:' || :'tid', 'login-fail:password:id-day:' || :'tid') AND count > 0;
COMMIT;
SQL
```
- `id-day` 키는 관리자 주소에는 원래 생기지 않는다(예외 적용 전 기록이 남아 있을 때를 위해 함께 지정).
- 관리자 계정도 사번 연결 여부와 무관하게 이메일 로그인이 허용된다(예외). 다른 ADMIN 계정은 사번이 연결돼 있으면 이메일 로그인이 거부된다 — 잠금이 아니라 정책이므로 이 SQL로 풀리지 않는다.
- 누가·언제·왜 풀었는지 운영 기록에 남긴다.

## 4. 푼 뒤 확인

- ①·②: 같은 키 목록으로 `SELECT count(*) … AND count > 0` 결과가 `0`이면 해제된 것.
- 전역: 행이 남아 있어도 막힌 것이 아니다. **현재 5분 창의 count가 100 이상**일 때만 막힌 상태:
  ```sh
  echo "SELECT count(*) FROM public.rate_limit_buckets WHERE key = 'login-fail:ktl:global' AND window_start = to_timestamp(floor(extract(epoch FROM now()) / 300) * 300) AT TIME ZONE 'UTC' AND count >= 100;" | wbs_psql -Atq -f -
  ```
- IP: 현재 10분 창(`300`→`600`)의 count가 30 이상일 때만 막힌 상태(공인 주소에만 행이 생긴다).
- 그다음 사용자에게 다시 로그인해 보게 한다.

## 5. 주의

- **해제는 비밀번호 대입 창을 다시 여는 행위다.** 본인 확인(전화·대면) 없이 풀지 않는다.
- 반복해서 잠기는 사번은 대입 공격 대상일 수 있다. 해제보다 원인 확인(로그의 429 빈도, 그룹웨어 쪽 AD 잠금 여부)이 먼저다.
- **누가·언제·왜·무엇을 풀었는지 운영 기록에 남긴다**(DB에는 `updated_at`만 남는다).
- 앱 한도는 회사 AD 계정 잠금과 별개다. AD에서 잠겼다면 이 SQL로 풀리지 않는다(그룹웨어·AD 관리자에게 요청).
- 이 절차가 바꾸는 것은 `public.rate_limit_buckets`의 `count`·`updated_at`뿐이다. 다른 테이블은 건드리지 않는다.

## 6. 배치 전제(주소 판정) — 기본 안전(2026-12-28 3차 결정)

- 클라이언트 주소는 소켓 원격 주소(이미지의 `peer-addr-preload.cjs`)로 판정한다. **공인 주소에만** IP 버킷·게이트 IP당 자리·전역 차단을 건다.
  사설·클러스터 주소이거나 주소를 모르면(preload 없음 등) IP 버킷·IP당 자리는 없고, 실패는 관측용 키 `login-fail:<scope>:global-observe`에만 세며
  **거절에 쓰지 않는다**(공인 요청이 검사하는 `:global`과 키가 달라 사설 쪽 실패가 공인 사용자를 막지도 않는다).
  사번·이메일 한도와 전역 동시 처리 게이트(DB 2·그룹웨어 8·대기열)는 주소와 무관하게 그대로다. 설정은 필요 없다.
- 이유: 현재 매니페스트는 NodePort + `externalTrafficPolicy: Cluster`라 다른 노드로 넘길 때 SNAT되어 소켓 주소가 노드 주소로 바뀔 수 있고,
  https는 tls-edge 주소 하나로 보인다. 그런 공용 주소에 IP·전역 차단을 걸면 한 사람이 전사 로그인을 막을 수 있다.
- 원본의 헤어핀 NAT `192.168.0.1` 5배 규칙은 지웠다(사설 대역이라 원래부터 IP 한도를 받지 않음).
- 전달 헤더(`X-Forwarded-For` 오른쪽 값, 없으면 `X-Real-IP`)는 **소켓 상대가 `TRUSTED_PROXY_CIDRS`(선택, tls-edge 주소 하나씩 `/32`·IPv6 `/128`)일 때만** 쓰고
  그 사용자 주소로 위 판정을 다시 한다. **신뢰 프록시가 전달 헤더를 보내지 않으면 프록시 주소 자체로 판정**한다(사설이므로 주소 기준 한도 꺼짐).
  헤더를 보냈는데 값을 해석할 수 없으면 프록시 주소를 키로 주소 기준 한도를 **켠다**(`trusted-proxy-badheader` — 해석 불가 값으로 면제를 얻지 못하게).
- **주소 정규화는 하나**(`src/lib/cidr.ts` `canonicalIp`, 4차 결정 a): IPv4-mapped 표기(`::ffff:8.8.8.8`, `::ffff:0808:0808`, `0:0:0:0:0:ffff:808:808`)는
  IPv4(`8.8.8.8`)로, IPv6는 소문자 압축 표기(`2001:DB8:0:0:0:0:0:1` → `2001:db8::1`)로 바꾼 뒤 공인 판정·IP 버킷 키·게이트 키·로그에 같은 값을 쓴다.
  앞자리 0(`08.8.8.8`)·범위를 넘는 옥텟(`1.2.3.256`)은 주소로 보지 않는다.
  설정 전 tls-edge가 XFF를 덮어쓰는지 확인하는 방법: `docs/tanzu-deploy.md` §1 '클라이언트 주소'.
- 관측: 429마다 서버 로그 `[auth] 429 <throttled|busy> scope=<ktl|otp|password> source=<socket-public|socket-private|socket-unknown|trusted-proxy-xff|trusted-proxy-noheader|trusted-proxy-badheader> ip=<주소|-> ipLimits=<on|off>`
  (사번·이메일·비밀값 없음. `TRUST_PROXY=1` 모드에서는 `source=proxy-xff|proxy-noheader` — 이 배치에서는 켜지 않는다). http·https 접속 주소 관측 절차(틀린 이메일 로그인 1회씩 → `rate_limit_buckets`의 IP 키 유무): `docs/tanzu-deploy.md` §2.

## 7. 알려진 한계

- **승격 뒤 기존 세션**: 이미 로그인한 사용자를 ADMIN으로 승격하면, 그 사용자의 기존 세션이 만료(7일) 때까지 관리자 권한으로 유효하다.
  권한을 요청마다 DB에서 읽는 설계(세션 쿠키에는 uid만)의 귀결이다 — 승격 즉시 그 세션으로 관리자 기능이 열린다. 후속 후보: 승격 시 그 사용자의 세션 무효화.
  임직원 로그인의 계정 연결은 세션 발급 직전에 USER·활성 조건을 원자적으로 확인하지만(`src/lib/ktl-user.ts`, 4차 결정 b), 그 뒤의 승격은 막지 않는다.
