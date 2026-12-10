import { PrismaClient } from '@prisma/client'
import bcrypt from 'bcryptjs'

const prisma = new PrismaClient()

async function main() {
  const count = await prisma.user.count()
  if (count > 0) {
    console.log('[seed] 기존 사용자가 존재하므로 초기 관리자 생성을 건너뜁니다.')
    return
  }

  const email = (process.env.ADMIN_EMAIL || 'admin@example.com').trim().toLowerCase()
  const name = (process.env.ADMIN_NAME || 'Administrator').trim()
  const password = process.env.ADMIN_PASSWORD
  if (!password) {
    throw new Error('ADMIN_PASSWORD 환경변수가 필요합니다 (초기 관리자 시드).')
  }
  const passwordHash = await bcrypt.hash(password, 10)

  const admin = await prisma.user.create({
    data: {
      email,
      name,
      department: '인프라/정보시스템 PM',
      passwordHash,
      systemRole: 'ADMIN',
      mustChangePassword: false,
    },
  })

  console.log(`[seed] 초기 관리자 계정 생성 완료: ${admin.email}`)
}

main()
  .catch((err) => {
    console.error('[seed] 오류:', err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
