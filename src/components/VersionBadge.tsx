'use client'

import { useEffect, useState } from 'react'

export function VersionBadge() {
  const [info, setInfo] = useState<{ version: string; updated: string } | null>(null)

  useEffect(() => {
    let active = true
    fetch('/api/version')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data?.version) {
          setInfo({ version: data.version, updated: data.updated || '' })
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  if (!info) return null

  return (
    <div
      className="fixed top-2 right-3 z-50 pointer-events-none select-none rounded-full bg-slate-900/80 px-2.5 py-0.5 text-[11px] font-mono text-slate-100 shadow-sm backdrop-blur-sm"
      title="배포 버전"
    >
      v{info.version}
      {info.updated ? ` · ${info.updated.slice(0, 10)}` : ''}
    </div>
  )
}
