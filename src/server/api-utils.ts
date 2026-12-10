import { NextResponse } from 'next/server'
import { AuthError } from '@/server/auth-guard'

export function handleApiError(err: unknown) {
  if (err instanceof AuthError) {
    return NextResponse.json({ error: err.message }, { status: err.status })
  }
  console.error('[API Error]', err)
  const message = err instanceof Error ? err.message : '서버 오류가 발생했습니다.'
  return NextResponse.json({ error: message }, { status: 500 })
}
