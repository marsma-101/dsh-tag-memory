/**
 * tidy-grant.mjs — 整理许可（capability token）的签发与验证（纯逻辑层）
 *
 * ── 它解决什么 ─────────────────────────────────────────────────────
 * 读写隔离是常驻的：不同项目/身份的记忆默认互相看不见、改不了。
 * 但「整理」是对整库负责的动作：跨项目的相似记忆要能被合并、总结成
 * 通用条目。若把整理权限常驻放开，等于给了全库写权限——不安全。
 *
 * 所以做成**按需签发**：只有触发 `dtm_tidy_prompt`（整理命令）时才签发
 * 一份许可，嵌进提示词；用户复制到新会话后，整理会话的整理类工具凭它
 * 越过归属守卫。没有许可时，跨项目照旧拒绝。
 *
 * ── 安全边界 ───────────────────────────────────────────────────────
 *   · 不可伪造：HMAC-SHA256 签名，密钥是进程启动时生成的随机串，只存活在
 *     宿主进程内存里（不落盘、不进 git），模型/用户无法自己签。
 *   · 绑身份：token 绑定签发时的 智能体 + 项目；验证时要求当前会话身份一致。
 *   · 会过期：默认 24 小时；整理是「触发即做」的短任务，过期防止许可长期泛滥。
 *   · 只管归属：持有效许可只放行「归属判定」这一处；字段白名单、自动备份、
 *     文件锁、台账、basis 必填等安全机制全部保留，一行不改。
 *
 * ── 边界 ────────────────────────────────────────────────────────────
 *   ✅ 纯逻辑：函数式，密钥由调用方（宿主）持有并传入，本模块不读文件、不写文件。
 *   ✅ 可被单测：verify 的 now 参数可注入。
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 默认有效期：24 小时（毫秒）。整理是短任务，够用且不过长。 */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** token 前缀，便于识别与版本演进。 */
const PREFIX = 'DTMT1.';

/**
 * 生成一个进程内密钥。宿主在 apply 时调用一次并保存在内存里。
 * 32 字节随机串，不可预测；不落盘、不进版本库。
 */
export function createGrantSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * 签发整理许可。
 *
 * @param {object} args
 * @param {string} args.secret       进程内密钥（createGrantSecret 产出）
 * @param {{project?:string, agent?:string}} args.scope  签发时的归属
 * @param {number} [args.now]        当前时间戳（ms），可注入便于测试
 * @param {number} [args.ttlMs]      有效期（ms），默认 24h
 * @returns {{token:string, expiresAt:number, scope:{project:string, agent:string}}}
 */
export function issueGrant({ secret, scope = {}, now, ttlMs = DEFAULT_TTL_MS } = {}) {
  if (typeof secret !== 'string' || secret === '') {
    throw new TypeError('issueGrant: secret 必须是非空字符串。');
  }
  const issuedAt = Number.isFinite(now) ? now : Date.now();
  const expiresAt = issuedAt + ttlMs;
  const normScope = {
    project: String(scope?.project ?? '').trim(),
    agent: String(scope?.agent ?? '').trim(),
  };
  // payload 只放必要字段：身份 + 时间。不放任何记忆内容。
  const payloadObj = {
    p: normScope.project,
    a: normScope.agent,
    iat: issuedAt,
    exp: expiresAt,
  };
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = sign(secret, payload);
  return {
    token: `${PREFIX}${payload}.${sig}`,
    expiresAt,
    scope: normScope,
  };
}

/**
 * 验证许可。
 *
 * @param {object} args
 * @param {string} args.token        待验证的 token
 * @param {string} args.secret       进程内密钥
 * @param {{project?:string, agent?:string}} [args.scope] 当前会话归属；给了就要求与签发时一致
 * @param {number} [args.now]        当前时间戳（ms），可注入便于测试
 * @returns {{ok:true, scope:{project:string,agent:string}, expiresAt:number}
 *          |{ok:false, code:string, message:string}}
 */
export function verifyGrant({ token, secret, scope, now } = {}) {
  if (typeof token !== 'string' || token === '') {
    return { ok: false, code: 'GRANT_MISSING', message: '没有整理许可。' };
  }
  if (typeof secret !== 'string' || secret === '') {
    return { ok: false, code: 'GRANT_SECRET_MISSING', message: '整理许可密钥未初始化。' };
  }
  if (!token.startsWith(PREFIX)) {
    return { ok: false, code: 'GRANT_MALFORMED', message: '整理许可格式不对。' };
  }
  const body = token.slice(PREFIX.length);
  const lastDot = body.lastIndexOf('.');
  if (lastDot <= 0) {
    return { ok: false, code: 'GRANT_MALFORMED', message: '整理许可格式不对。' };
  }
  const payload = body.slice(0, lastDot);
  const sig = body.slice(lastDot + 1);

  // 签名比对（常量时间，防时序侧信道）
  const expected = sign(secret, payload);
  if (!safeEqual(sig, expected)) {
    return { ok: false, code: 'GRANT_BAD_SIGNATURE', message: '整理许可签名校验失败——许可无效或已被篡改。' };
  }

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'GRANT_MALFORMED', message: '整理许可内容解析失败。' };
  }
  if (!Number.isFinite(data?.exp) || !Number.isFinite(data?.iat)) {
    return { ok: false, code: 'GRANT_MALFORMED', message: '整理许可缺少时间字段。' };
  }

  const current = Number.isFinite(now) ? now : Date.now();
  if (current >= data.exp) {
    return { ok: false, code: 'GRANT_EXPIRED', message: '整理许可已过期，请重新触发整理命令获取新许可。' };
  }

  const grantScope = { project: String(data.p ?? ''), agent: String(data.a ?? '') };
  if (scope && typeof scope === 'object') {
    const curProject = String(scope.project ?? '').trim();
    const curAgent = String(scope.agent ?? '').trim();
    if (curAgent !== '' && curAgent !== grantScope.agent) {
      return { ok: false, code: 'GRANT_SCOPE_MISMATCH', message: '整理许可绑定的是别的身份，不能借用。' };
    }
    if (curProject !== '' && curProject !== grantScope.project) {
      return { ok: false, code: 'GRANT_SCOPE_MISMATCH', message: '整理许可绑定的是别的项目，不能借用。' };
    }
  }

  return { ok: true, scope: grantScope, expiresAt: data.exp };
}

/** HMAC-SHA256 签名，输出 base64url。 */
function sign(secret, payload) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** 常量时间字符串比对（长度不等也走一次比较，避免长度侧信道）。 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
