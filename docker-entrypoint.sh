#!/bin/sh
# docker-entrypoint.sh — web-wbs-hub
# 기동 순서: ① 설정 검사(AUTH_SECRET만 필수 — 실패하면 스키마를 건드리기 전에 중단, 나머지는 경고) → ② pre-push.sql(멱등) + prisma db push → ③ 최초 관리자·템플릿 seed(멱등)
#           → ④ 소켓 주소 preload를 NODE_OPTIONS에 걸고 서버 시작.
# 근거(원본): work-library bf38b8d docker-entrypoint.sh(KTL 키 검사·preload 블록). 차이: 이 서비스는 migrate deploy 대신 db push,
# AUTH_SECRET 길이 검사를 여기서도 한다(앱 instrumentation.ts와 이중), 그리고 2026-12-28 총괄 결정으로
# KTL 키 없음(결정 E)·preload 없음(결정 B)은 기동을 막지 않고 경고만 한다.
# (키가 없으면 임직원 로그인만 503, preload가 없으면 IP 단위 한도만 건너뜀 — 사번·이메일·전역 한도는 그대로.)
set -e

# ① 필수 설정 검사 — 값은 출력하지 않는다.
# KTL 그룹웨어 인증 AES 키(코드 기본값 없음). 없으면 경고만 — 임직원 로그인 라우트가 503, 이메일 로그인은 동작(결정 E).
if [ -z "$(printf '%s' "${KTL_AUTH_AES_KEY:-}" | tr -d '[:space:]')" ]; then
  echo "[entrypoint] 경고: KTL_AUTH_AES_KEY 가 설정되지 않았습니다 — 임직원(사번) 로그인은 503으로 응답합니다. Secret에 키를 넣고 재시작하면 켜집니다." >&2
fi

# 세션·pending 서명 키는 32바이트 이상(서비스 전용, openssl rand -base64 32).
if [ "$(printf '%s' "${AUTH_SECRET:-}" | wc -c | tr -d '[:space:]')" -lt 32 ]; then
  echo "[entrypoint] AUTH_SECRET 이 없거나 32바이트 미만입니다 — 서비스 전용 키(openssl rand -base64 32)를 env(Secret)로 주입한 뒤 기동하세요." >&2
  exit 1
fi

# 소켓 원격 주소 preload(scripts/peer-addr-preload.cjs, 이미지에 포함)가 없으면 IP 단위 로그인 한도를 걸 수 없다.
# 결정 B: 기동은 막지 않고 경고만 — IP를 모르면 IP 단위 한도만 건너뛴다(사번·이메일·전역 한도가 주 장치).
if [ ! -f /app/peer-addr-preload.cjs ] && [ "${TRUST_PROXY:-}" != "1" ]; then
  echo "[entrypoint] 경고: /app/peer-addr-preload.cjs 가 없고 TRUST_PROXY=1도 아닙니다 — IP 단위 로그인 한도 없이 동작합니다(이미지 빌드 확인)." >&2
fi

# ② 스키마 반영(추가형 변경만 — 열 삭제·NOT NULL 강화가 섞이면 db push가 거부하고 기동이 멈춘다. --accept-data-loss는 쓰지 않는다).
#    먼저 멱등 SQL(prisma/pre-push.sql)로 새 unique 열을 만든다 — 없으면 db push가 unique 추가를 데이터 손실 경고로 보고 거부한다.
echo "[entrypoint] Prisma pre-push SQL (idempotent)..."
node node_modules/prisma/build/index.js db execute --file prisma/pre-push.sql --schema prisma/schema.prisma
echo "[entrypoint] Prisma db push..."
node node_modules/prisma/build/index.js db push --skip-generate

# ③ 최초 관리자(ADMIN_EMAIL·ADMIN_PASSWORD, 사용자가 0명일 때만) & 템플릿
echo "[entrypoint] Seed initial admin & templates (idempotent)..."
node prisma/dist/seed.js

# ④ 소켓 원격 주소 preload — 서버 프로세스에만 건다(db push·seed에는 불필요).
# command를 덮어써도(node server.js 등) 적용되도록 CMD가 아니라 여기서 NODE_OPTIONS에 덧붙인다. 기존 NODE_OPTIONS는 보존.
if [ -f /app/peer-addr-preload.cjs ]; then
  export NODE_OPTIONS="--require /app/peer-addr-preload.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}"
fi

echo "[entrypoint] Starting web-wbs-hub server..."
exec "$@"
