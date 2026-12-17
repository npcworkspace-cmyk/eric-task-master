import { isSensitiveKey, redactSensitiveText } from './redaction.mjs';

const privateText = /\b(?:log ?(?:in|out)|sign ?(?:up|in|out)|password|pin|passcode|passphrase|otp|totp|captcha|authenticate|authorization|verification|verify|secret|api ?key|token|session|cookie|bearer|credential|email|e mail|phone|card|billing|payment|address|account|username|private|redacted)\b|密码|验证码|密钥|登录|账号|账户|邮箱|手机|支付|卡号|身份证/iu;
const consequential = /\b(?:yes|ok|agree|accept|reject|allow|authorize|approve|consent|confirm|order|cart|checkout|pay|purchase|buy|book|donate|register|subscribe|unsubscribe|save|send|submit|publish|post|share|upload|download|install|create|add|update|edit|invite|follow|like|join|cancel|reset|remove|delete|discard|clear|transfer|commit|apply changes)\b|同意|接受|拒绝|确认|允许|授权|提交|保存|发送|发布|购买|付款|下单|注册|订阅|上传|下载|删除|创建|新增|重置|关注|点赞/iu;
const words = text => text.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ');
export const publicControlLabel = text => publicText(text) && !consequential.test(words(text));

export function publicText(text, limit = 80) {
  if (typeof text !== 'string' || text.length > limit || !text || text.trim() !== text) return false;
  const plain = text.normalize('NFKC');
  return /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .,:!?&+'’()%_-]*$/u.test(plain) &&
    !/[…\p{Cc}\p{Cf}]/u.test(text) &&
    !/(?:\d[ -]?){6}|[a-z0-9_-]{28,}|(?:javascript|data|file|https?|vbscript):|(?:alert|eval|confirm|prompt|fetch|function)\s*\(/iu.test(plain) &&
    !isSensitiveKey(plain) && redactSensitiveText(plain) === plain &&
    // Common public event headings, not an arbitrary "session <value>".
    (!privateText.test(words(plain)) || /^session (?:summary|schedule|times?|agenda|details|title|duration|overview|start|end)$/iu.test(plain));
}
