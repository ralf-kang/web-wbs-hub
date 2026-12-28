/**
 * KTL 그룹웨어 2단계 인증을 통과한 사원번호를 wbs-hub User에 연결한다(JIT 가입).
 * 근거(원본): work-library bf38b8d src/lib/auth/resolve-user.ts `resolveKtlUser`의 **규칙** —
 *   기존 계정 우선 매칭, 새 계정만 형식 검사(normalizeEmail), 이 경로로 관리자 권한을 새로 주지 않음.
 * 이 저장소의 키 차이(기준 §6.3-7): 원본은 이메일만 키로 쓰지만 여기서는 `User.employeeNo`(unique)가 1차 키다.
 *  1) 사번 정규화(NFKC → trim → 소문자). '@'·공백·제어문자 포함·빈 값·64자 초과는 거부
 *  2) employeeNo 일치 계정 → 로그인(비활성이면 거부)
 *  3) 없으면 email `${사번}@ktl.re.kr` 일치 계정 → 비활성이면 거부, 다른 사번이 이미 연결돼 있으면 거부, 아니면 employeeNo를 채워 연결
 *  4) 없으면 자동 생성 — 새 주소가 normalizeEmail 형식 검사를 통과할 때만.
 *     isActive true, systemRole USER(관리자 신규 부여 없음), 프로젝트 권한 없음, name=사번(그룹웨어가 이름을 주지 않음 — 사용자가 「내 정보」에서 수정),
 *     passwordHash null(이메일 로그인·비밀번호 변경 불가)
 *  - 동시 첫 로그인으로 unique 충돌(P2002)이 나면 처음부터 한 번 다시 조회한다(500 대신 기존 계정으로 로그인).
 *  - **관리자 계정 보호(2026-12-28 3차 결정)**: 찾은 계정(사번으로든 이메일로든)이 systemRole ADMIN이거나 email이 ADMIN_EMAIL(정규화 비교)이면
 *    연결·로그인하지 않는다 → 비활성 계정과 **같은 403·같은 문구**(KTL_DISABLED_MESSAGE). 이 판정은 그룹웨어 OTP 통과 뒤(라우트가 이 함수를
 *    부르는 시점)에만 하므로 OTP를 모르는 사람에게 계정 존재 여부가 드러나지 않는다. 같은 문구를 쓰는 이유: 문구로 "관리자 계정이 있다"는
 *    사실을 알리지 않기 위함(정상 직원에게는 어차피 관리자에게 문의하라는 안내로 충분). 자동 생성 경로는 USER라 해당 없음.
 *  - **조건부 연결·확인(2026-12-28 4차 결정 b)**: 조회 → 판정 → 쓰기 사이에 계정이 ADMIN으로 승격·비활성화·다른 사번 연결될 수 있으므로,
 *    세션을 돌려주기 전 마지막 단계는 항상 `updateMany({ where: { id, employeeNo: null|같은 사번, systemRole: 'USER', isActive: true,
 *    email ≠ ADMIN_EMAIL }, data: { employeeNo } })` 한 문장이다(행 잠금 아래 조건 확인 + 연결을 원자적으로). 사번으로 이미 연결된 계정도
 *    같은 조건으로 (값이 같은) 쓰기를 해 그 순간의 USER·활성 상태를 원자적으로 확인한다. count가 0이면 다시 조회해
 *    보호·비활성 → 403(같은 문구), 다른 사번 연결 → 기존 충돌 처리, 그 밖(경쟁이 풀린 경우) → 처음부터 한 번 다시.
 *    남는 창: 이 확인 직후 ~ 세션 쿠키 발급 사이의 승격, 그리고 이미 발급된 세션의 승격 — 권한은 요청마다 DB에서 읽으므로
 *    세션 만료(7일)까지 관리자 권한이 유효하다(docs/login-throttle-ops.md 알려진 한계, 후속 후보: 승격 시 세션 무효화).
 *  - 원본의 최고관리자 차단(isSuperAdminIdentity)·SEED_ADMIN 부여·감사 로그·lastLoginAt은 없다:
 *    이 서비스에는 최고관리자 경로가 없고(총괄 결정), User에 lastLoginAt이 없으며 감사 로그(TaskAuditLog)는 작업 단위다.
 * 테스트에서 가짜 DB를 넣기 위해 prisma 싱글턴 대신 db를 인자로 받는다(구조적 최소 타입).
 */
import { normalizeEmail } from './email'

export const KTL_EMAIL_DOMAIN = 'ktl.re.kr'
export const KTL_DISABLED_MESSAGE = '비활성화된 계정입니다. 관리자에게 문의하세요.'
export const KTL_INVALID_ID_MESSAGE = '사원번호 형식이 올바르지 않습니다.'
export const KTL_INVALID_EMAIL_MESSAGE = '계정 주소 형식이 올바르지 않아 새 계정을 만들 수 없습니다. 관리자에게 문의하세요.'
export const KTL_CONFLICT_MESSAGE = '이 사원번호와 연결할 수 없는 계정입니다. 관리자에게 문의하세요.'

export interface KtlUserRow {
  id: string
  isActive: boolean
  employeeNo: string | null
  email: string
  systemRole: string
}

export interface ResolveKtlUserOptions {
  /** env ADMIN_EMAIL(시스템 관리자 예외 주소). 이 주소의 계정에는 KTL로 연결·로그인하지 않는다. */
  adminEmail?: string | null
}

const emailKey = (e: string) => normalizeEmail(e) ?? e.normalize('NFKC').trim().toLowerCase()

/** KTL 로그인으로 연결·로그인하면 안 되는 계정인가(ADMIN 또는 ADMIN_EMAIL). */
export function isKtlProtectedAccount(row: Pick<KtlUserRow, 'email' | 'systemRole'>, adminEmail?: string | null): boolean {
  if (row.systemRole === 'ADMIN') return true
  const admin = adminEmail?.trim()
  return !!admin && emailKey(row.email) === emailKey(admin)
}

/** 조건부 연결·확인의 where(Prisma UserWhereInput의 부분 집합). */
export interface KtlClaimWhere {
  id: string
  OR: [{ employeeNo: null }, { employeeNo: string }]
  systemRole: 'USER'
  isActive: true
  /** SQL `email <> $n` 정확 비교. ILIKE(Prisma mode 'insensitive')는 `_`·`%`가 와일드카드라 쓰지 않는다(4차 리뷰 1). */
  NOT?: { email: string }
}

export interface KtlUserDb {
  user: {
    findUnique(args: { where: { employeeNo: string } | { email: string } | { id: string } }): Promise<KtlUserRow | null>
    updateMany(args: { where: KtlClaimWhere; data: { employeeNo: string } }): Promise<{ count: number }>
    create(args: {
      data: {
        email: string
        name: string
        employeeNo: string
        passwordHash: null
        systemRole: 'USER'
        isActive: true
        mustChangePassword: false
      }
    }): Promise<KtlUserRow>
  }
}

export type ResolveKtlUserResult =
  | { kind: 'session'; userId: string; created: boolean }
  | { kind: 'disabled'; message: string }
  | { kind: 'invalid'; message: string }

/** 사번 정규화: NFKC → trim → 소문자. '@'·공백·제어문자가 있거나 비었거나 64자를 넘으면 null. */
export function normalizeEmployeeNo(raw: string): string | null {
  const v = raw.normalize('NFKC').trim().toLowerCase()
  if (!v || v.length > 64) return null
  if (/[@\s]/.test(v) || /[\u0000-\u001f\u007f]/.test(v)) return null
  return v
}

export function ktlEmailFor(employeeNo: string): string {
  return `${employeeNo}@${KTL_EMAIL_DOMAIN}`
}

/**
 * 초대 링크 '비로그인 신규 가입'으로 `*@ktl.re.kr` 계정을 만들지 못하게 하는 판정.
 * (그렇지 않으면 제3자가 남의 `사번@ktl.re.kr`을 비밀번호와 함께 선점 → 그 직원의 첫 KTL 로그인이 그 계정에 연결된다.)
 */
export function isKtlReservedEmail(email: string): boolean {
  return email.normalize('NFKC').trim().toLowerCase().endsWith(`@${KTL_EMAIL_DOMAIN}`)
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === 'P2002'
}

/** 조건부 쓰기가 0건인데 다시 조회해 보니 막을 이유가 없을 때(경쟁이 풀림) — resolveKtlUser가 처음부터 한 번 다시 한다. */
class KtlClaimRace extends Error {}

/**
 * 세션 직전의 원자적 확인 + 연결: id 계정이 (사번 미연결 또는 같은 사번)·USER·활성·ADMIN_EMAIL 아님일 때만 employeeNo를 쓴다.
 * 0건이면 다시 조회해 원인별로 돌려준다.
 */
async function claim(db: KtlUserDb, id: string, employeeNo: string, opts: ResolveKtlUserOptions): Promise<ResolveKtlUserResult> {
  const admin = opts.adminEmail?.trim()
  const where: KtlClaimWhere = { id, OR: [{ employeeNo: null }, { employeeNo }], systemRole: 'USER', isActive: true }
  // ADMIN_EMAIL 제외는 **정확 비교**(SQL `<>`). 대소문자 무시 비교(mode 'insensitive')는 Prisma 5가 ILIKE로 바꿔
  // ADMIN_EMAIL의 `_`·`%`를 와일드카드로 해석한다 → 'a1_2@…'가 'a1b2@…' 일반 계정까지 막아 영구 500(4차 리뷰 1, 실제 PG 재현).
  // 근거(전제): User.email은 모든 저장 경로에서 소문자로 저장된다 —
  //   관리자 발급 src/app/api/admin/users/route.ts(trim().toLowerCase(), zod email = ASCII만),
  //   초대 가입 src/app/api/invites/[token]/route.ts(같음), KTL 자동 생성 이 파일 resolveOnce(normalizeEmail),
  //   시드 prisma/seed.ts(trim().toLowerCase()). email을 바꾸는 API는 없다. 그래서 emailKey(소문자)와 정확 비교로 충분하다.
  //   (ADMIN 계정 자체는 systemRole 조건으로도 막힌다. 이 조건은 USER로 강등된 ADMIN_EMAIL 계정용.)
  if (admin) where.NOT = { email: emailKey(admin) }
  const { count } = await db.user.updateMany({ where, data: { employeeNo } })
  if (count === 1) return { kind: 'session', userId: id, created: false }
  const now = await db.user.findUnique({ where: { id } })
  if (!now || !now.isActive || isKtlProtectedAccount(now, opts.adminEmail)) return { kind: 'disabled', message: KTL_DISABLED_MESSAGE }
  if (now.employeeNo && now.employeeNo !== employeeNo) return { kind: 'invalid', message: KTL_CONFLICT_MESSAGE }
  throw new KtlClaimRace()
}

async function resolveOnce(db: KtlUserDb, employeeNo: string, opts: ResolveKtlUserOptions): Promise<ResolveKtlUserResult> {
  const byEmpNo = await db.user.findUnique({ where: { employeeNo } })
  if (byEmpNo) {
    if (!byEmpNo.isActive || isKtlProtectedAccount(byEmpNo, opts.adminEmail)) return { kind: 'disabled', message: KTL_DISABLED_MESSAGE }
    // 조회 뒤 승격·비활성화가 끼어들 수 있으므로 세션 직전에 같은 조건으로 원자적 확인(값이 같은 쓰기).
    return claim(db, byEmpNo.id, employeeNo, opts)
  }

  const email = ktlEmailFor(employeeNo)
  const byEmail = await db.user.findUnique({ where: { email } })
  if (byEmail) {
    // 관리자 계정이면 employeeNo를 채우지 않는다(연결 자체를 막음) — 비활성과 같은 응답.
    if (!byEmail.isActive || isKtlProtectedAccount(byEmail, opts.adminEmail)) return { kind: 'disabled', message: KTL_DISABLED_MESSAGE }
    // 이미 다른 사번이 연결된 계정이면 덮어쓰지 않는다(employeeNo 조회에서 안 잡혔으므로 다른 값).
    if (byEmail.employeeNo && byEmail.employeeNo !== employeeNo) {
      return { kind: 'invalid', message: KTL_CONFLICT_MESSAGE }
    }
    // 판정과 연결 사이의 승격·비활성화·다른 사번 연결을 막는 조건부 연결(4차 결정 b).
    return claim(db, byEmail.id, employeeNo, opts)
  }

  // 새 계정은 형식 검사를 통과한 주소로만(형식이 맞으면 normalizeEmail 결과는 email과 같은 문자열).
  const validEmail = normalizeEmail(email)
  if (!validEmail) return { kind: 'invalid', message: KTL_INVALID_EMAIL_MESSAGE }

  const created = await db.user.create({
    data: {
      email: validEmail,
      name: employeeNo,
      employeeNo,
      passwordHash: null,
      systemRole: 'USER',
      isActive: true,
      mustChangePassword: false,
    },
  })
  return { kind: 'session', userId: created.id, created: true }
}

export async function resolveKtlUser(db: KtlUserDb, loginId: string, opts: ResolveKtlUserOptions = {}): Promise<ResolveKtlUserResult> {
  const employeeNo = normalizeEmployeeNo(loginId)
  if (!employeeNo) return { kind: 'invalid', message: KTL_INVALID_ID_MESSAGE }
  try {
    return await resolveOnce(db, employeeNo, opts)
  } catch (e) {
    // 동시 첫 로그인(같은 사번 두 요청이 동시에 create/연결) → 먼저 끝난 쪽 계정으로 다시 조회.
    // 조건부 연결이 0건이었지만 다시 보니 막을 이유가 없던 경우(KtlClaimRace)도 한 번만 다시(두 번째도 그러면 예외 → 500).
    if (!isUniqueViolation(e) && !(e instanceof KtlClaimRace)) throw e
    return resolveOnce(db, employeeNo, opts)
  }
}
