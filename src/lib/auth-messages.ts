/**
 * 로그인 응답 고정 문구. 근거(원본): work-library bf38b8d src/lib/auth/messages.ts.
 * 자격 증명 거부는 사유와 무관하게 문구 하나 — 그룹웨어 메시지를 그대로 내보내면 사번 존재 여부가 드러날 수 있고,
 * 이메일 로그인도 계정 존재·비활성·비밀번호 없음(KTL 전용 계정)을 구분하지 않는다.
 */
export const KTL_REJECTED_MESSAGE = '사원번호 또는 비밀번호가 올바르지 않습니다.'
export const OTP_REJECTED_MESSAGE = 'OTP 인증번호가 올바르지 않습니다.'
export const PASSWORD_REJECTED_MESSAGE = '이메일 또는 비밀번호가 올바르지 않습니다.'
export const UPSTREAM_UNREACHABLE_MESSAGE = '인증 서버에 연결할 수 없습니다.'
export const PENDING_INVALID_MESSAGE = '인증 세션이 만료되었거나 올바르지 않습니다. 처음부터 다시 시도해주세요.'
export const BAD_REQUEST_MESSAGE = '잘못된 요청입니다.'
/** 그룹웨어 키(KTL_AUTH_AES_KEY) 미설정 — 임직원 로그인 라우트 503(결정 E: 키가 없어도 서비스는 기동, 이메일 로그인은 동작). */
export const KTL_UNAVAILABLE_MESSAGE = '임직원(사번) 로그인을 현재 사용할 수 없습니다. 관리자에게 문의해 주세요.'
