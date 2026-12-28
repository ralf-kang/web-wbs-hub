import { redirect } from 'next/navigation'
import { safeNextPath } from '@/lib/next-path'
import { getCurrentUser } from '@/server/auth-guard'
import { LoginForm } from './LoginForm'

// 세션 확인(DB 재조회)을 요청 시점에 한다.
export const dynamic = 'force-dynamic'

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const sp = await searchParams
  // 같은 출처 경로만(src/lib/next-path.ts — '//'·백슬래시·제어문자·origin 변경 거부)
  const next = safeNextPath(sp.next)
  // 이미 로그인된 사용자(DB 재조회로 활성 확인)는 바로 이동
  if (await getCurrentUser()) redirect(next)
  // 결정 E: 그룹웨어 키가 없어도 서비스는 뜬다 — 임직원 탭에 '현재 사용할 수 없음'만 보여 준다(키 값 자체는 내려보내지 않음).
  return <LoginForm next={next} ktlEnabled={!!process.env.KTL_AUTH_AES_KEY?.trim()} />
}
