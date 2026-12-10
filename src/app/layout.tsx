import type { Metadata } from 'next'
import './globals.css'
import { VersionBadge } from '@/components/VersionBadge'

export const metadata: Metadata = {
  title: 'WBS Hub — 엑셀 기반 프로젝트 일정 협업',
  description: '정보시스템·인프라 구축 사업의 엑셀(XLGantt) WBS를 웹에서 즉시 수정하고 논의·관리하는 협업 플랫폼',
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="ko">
      <body className="min-h-screen antialiased bg-slate-50 text-slate-900">
        <VersionBadge />
        {children}
      </body>
    </html>
  )
}
