import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateInviteToken,
  hashPassword,
  sha256Hex,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../src/lib/auth'
import { canComment, canEditWbs, canManageProject, hasMinRole } from '../src/lib/permissions'
import { ensureTestAuthSecret } from './helpers/fake-db'

// 서명 키는 실행 중 생성(32바이트 이상 — 코드 기본 키가 없어졌으므로 시험이 직접 넣는다)
ensureTestAuthSecret()

describe('auth and permissions', () => {
  it('signs and verifies JWT session tokens', async () => {
    const token = await signSessionToken({ userId: 'user_123' })
    const decoded = await verifySessionToken(token)
    assert.deepEqual(decoded, { userId: 'user_123' })
    assert.equal(await verifySessionToken('invalid.token.value'), null)
  })

  it('hashes and verifies passwords and invite tokens', async () => {
    const hash = await hashPassword('Secret123!')
    assert.equal(await verifyPassword('Secret123!', hash), true)
    assert.equal(await verifyPassword('WrongPass', hash), false)

    const invite = generateInviteToken()
    assert.ok(invite.length > 20)
    assert.equal(sha256Hex(invite).length, 64)
  })

  it('enforces hierarchical project role permissions', () => {
    assert.equal(canManageProject('OWNER'), true)
    assert.equal(canManageProject('EDITOR'), false)

    assert.equal(canEditWbs('EDITOR'), true)
    assert.equal(canEditWbs('COMMENTER'), false)

    assert.equal(canComment('COMMENTER'), true)
    assert.equal(canComment('VIEWER'), false)

    assert.equal(hasMinRole('VIEWER', 'VIEWER'), true)
    assert.equal(hasMinRole(null, 'VIEWER'), false)
  })
})
