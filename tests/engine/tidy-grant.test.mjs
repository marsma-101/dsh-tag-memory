/**
 * tidy-grant.test.mjs — 整理许可（capability token）单测
 *
 * 覆盖：签发/验签、绑身份、过期、防伪造、防篡改、进程内密钥隔离。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGrantSecret,
  issueGrant,
  verifyGrant,
  DEFAULT_TTL_MS,
} from '../../lib/engine/tidy-grant.mjs';

const NOW = 1_700_000_000_000;

test('G1 签发后能验证通过，scope 一致', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { project: 'dsh-tag-memory', agent: '萧潇' }, now: NOW });
  assert.ok(g.token.startsWith('DTMT1.'));
  assert.equal(g.expiresAt, NOW + DEFAULT_TTL_MS);
  const v = verifyGrant({ token: g.token, secret, scope: { project: 'dsh-tag-memory', agent: '萧潇' }, now: NOW + 1000 });
  assert.equal(v.ok, true);
  assert.deepEqual(v.scope, { project: 'dsh-tag-memory', agent: '萧潇' });
});

test('G2 身份不符 → GRANT_SCOPE_MISMATCH', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { project: 'dsh-tag-memory', agent: '萧潇' }, now: NOW });
  const v = verifyGrant({ token: g.token, secret, scope: { project: 'dsh-tag-memory', agent: '别人' }, now: NOW + 1 });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'GRANT_SCOPE_MISMATCH');
});

test('G3 项目不符 → GRANT_SCOPE_MISMATCH', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { project: 'dsh-tag-memory', agent: '萧潇' }, now: NOW });
  const v = verifyGrant({ token: g.token, secret, scope: { project: '别的项目', agent: '萧潇' }, now: NOW + 1 });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'GRANT_SCOPE_MISMATCH');
});

test('G4 过期 → GRANT_EXPIRED', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { agent: '萧潇' }, now: NOW, ttlMs: 1000 });
  const v = verifyGrant({ token: g.token, secret, now: NOW + 1000 });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'GRANT_EXPIRED');
});

test('G5 篡改签名 → GRANT_BAD_SIGNATURE', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { agent: '萧潇' }, now: NOW });
  const tampered = g.token.slice(0, -1) + (g.token.endsWith('A') ? 'B' : 'A');
  const v = verifyGrant({ token: tampered, secret, now: NOW + 1 });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'GRANT_BAD_SIGNATURE');
});

test('G6 不同密钥签的 token 验不过（进程隔离）', () => {
  const secretA = createGrantSecret();
  const secretB = createGrantSecret();
  const g = issueGrant({ secret: secretA, scope: { agent: '萧潇' }, now: NOW });
  const v = verifyGrant({ token: g.token, secret: secretB, now: NOW + 1 });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'GRANT_BAD_SIGNATURE');
});

test('G7 缺 token / 格式错 → 明确错误码', () => {
  const secret = createGrantSecret();
  assert.equal(verifyGrant({ secret, now: NOW }).code, 'GRANT_MISSING');
  assert.equal(verifyGrant({ token: 'garbage', secret, now: NOW }).code, 'GRANT_MALFORMED');
});

test('G8 不传 scope 时不校验身份（读全库场景可只验签+过期）', () => {
  const secret = createGrantSecret();
  const g = issueGrant({ secret, scope: { agent: '萧潇' }, now: NOW });
  const v = verifyGrant({ token: g.token, secret, now: NOW + 1 });
  assert.equal(v.ok, true);
});
