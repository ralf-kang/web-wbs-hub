/**
 * 서버 기동 시 1회 실행(Next instrumentation). 근거(원본): work-library bf38b8d src/instrumentation.ts.
 * 필수 비밀이 없거나 약하면 예외를 던져 기동을 실패시킨다(값은 출력하지 않음):
 *  - AUTH_SECRET 미설정 또는 32바이트 미만(세션·pending 서명 키)
 * KTL_AUTH_AES_KEY 미설정은 경고만(결정 E, 2026-12-28) — 임직원 로그인 라우트가 503, 로그인 화면 임직원 탭은 '현재 사용할 수 없음'.
 *    ※ 원본은 AUTH_SECRET을 요청 시점에만 검사한다. 여기서는 기동 시에도 검사한다 — /api/health는 서명 키를 쓰지 않아
 *      키가 틀린 파드가 헬스 체크를 통과한 채 모든 화면에서 500을 내는 것을 막기 위함(기준 문서와 다른 점).
 * IP 판정 방식은 경고·안내만(preload·TRUST_PROXY가 둘 다 없으면 IP 단위 한도만 건너뜀 — 결정 B).
 */
export async function register() {
  // IP 판정(소켓 주소 preload 표식)·비밀 검사는 Node 서버 프로세스에서만 의미가 있다(Edge 런타임에는 preload가 없다).
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  // Node 전용 모듈(node:net — src/lib/cidr.ts)이 Edge 번들에 끌려가지 않게 nodejs 분기 안에서만 불러온다.
  const { ipSourceNotice, trustProxyWarning } = await import('./lib/client-ip')
  const { internalCidrsNotice } = await import('./lib/ip-budget')
  const { getAuthSecret } = await import('./lib/session')
  if (!process.env.KTL_AUTH_AES_KEY?.trim()) {
    console.warn('[startup] 경고: KTL_AUTH_AES_KEY 환경변수가 없습니다 — 임직원(사번) 로그인은 503으로 응답합니다(이메일 로그인은 동작).')
  }
  try {
    getAuthSecret()
  } catch (e) {
    throw new Error(`[startup] ${(e as Error).message} — 서비스 전용 AUTH_SECRET(openssl rand -base64 32)을 env로 주입한 뒤 기동하세요.`)
  }
  const warn = trustProxyWarning()
  if (warn) console.warn(warn)
  const notice = ipSourceNotice()
  if (notice) console.log(notice)
  const cidrs = internalCidrsNotice()
  if (cidrs) console.log(cidrs)
}
