/**
 * 서버 기동 시 1회 실행(Next instrumentation). 근거(원본): work-library bf38b8d src/instrumentation.ts.
 * 필수 비밀이 없거나 약하면 예외를 던져 기동을 실패시킨다(값은 출력하지 않음):
 *  - KTL_AUTH_AES_KEY 미설정(그룹웨어 요청 암호화 키 — 코드 기본값 없음)
 *  - AUTH_SECRET 미설정 또는 32바이트 미만(세션·pending 서명 키)
 *    ※ 원본은 AUTH_SECRET을 요청 시점에만 검사한다. 여기서는 기동 시에도 검사한다 — /api/health는 서명 키를 쓰지 않아
 *      키가 틀린 파드가 헬스 체크를 통과한 채 모든 화면에서 500을 내는 것을 막기 위함(기준 문서와 다른 점).
 * IP 판정 방식은 경고·안내만(preload·TRUST_PROXY가 둘 다 없으면 docker-entrypoint.sh가 먼저 기동을 거부하고, 우회 기동이면 로그인 경로가 503).
 */
import { ipSourceNotice, trustProxyWarning } from './lib/client-ip'
import { getAuthSecret } from './lib/session'

export function register() {
  // IP 판정(소켓 주소 preload 표식)·비밀 검사는 Node 서버 프로세스에서만 의미가 있다(Edge 런타임에는 preload가 없다).
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  if (!process.env.KTL_AUTH_AES_KEY?.trim()) {
    throw new Error('[startup] KTL_AUTH_AES_KEY 환경변수가 없습니다 — 그룹웨어 인증 키를 env로 주입한 뒤 기동하세요.')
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
}
