import { redactSensitiveText } from './redaction.mjs';

export const labelKey = label => label?.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');

// Learning, transfer and discovery must agree on what can identify a public link.
export function publicEntrance(item) {
  return item.role === 'link' && item.sameOriginLink === true && !!item.ref &&
    typeof item.name === 'string' && !!item.name.trim() && item.name.length <= 160 &&
    (!item.pointer || item.pointer === 'offscreen') && !item.disabled && !item.warned &&
    !item.private && !item.sensitive && !item.dataPrivate && item.nameExact !== false &&
    !item.nameRange && !item.nameContinuation && !/…|redacted|@|[\p{Cc}\p{Cf}]/iu.test(item.name.replace(/[\n\r\t]/gu,' '));
}

// linkKey is local to one COMPLETE scan. Only a single visible link can
// represent identical offscreen copies. Never compare keys across scans.
export function uniqueEntrance(peers,eligible) {
  if(peers.length===1) return eligible(peers[0]) ? peers[0] : undefined;
  const visible=peers.filter(i=>!i.pointer);
  const item=visible[0];
  if(visible.length!==1 || !Number.isSafeInteger(item.linkKey) || item.linkKey<1) return;
  if(peers.every(i=>eligible(i) && i.sameOriginLink===true && i.name===item.name &&
      i.linkKey===item.linkKey && i.window===item.window && (i===item || i.pointer==='offscreen' && i.ref!==item.ref)))
    return item;
}

// A conservative eligibility check, not a network sandbox. Also applied to
// explicit starting addresses and automatic learning, not just link labels.
export function cleanInformationURL(raw, origin) {
  try {
    const url=new URL(raw);
    const path=decodeURIComponent(url.pathname).normalize('NFKC');
    if (raw!==url.origin+url.pathname || !/^https?:$/u.test(url.protocol) ||
        origin && url.origin!==origin || /[%@?#\\\p{Cc}\p{Cf}]|redacted/iu.test(path) ||
        redactSensitiveText(path)!==path ||
        /\.(?:zip|tar|gz|exe|msi|dmg|pkg|deb|rpm|apk|iso|csv|xlsx?|docx?|pdf|rar|7z|bin|tgz)$/iu.test(path)) return false;
    return !/\b(?:log ?(?:in|out)|sign ?(?:in|out|up)|register|account|admin|checkout|cart|payment|pay|order|purchase|submit|delete|remove|unsubscribe|subscribe|accept|confirm|authorize|authenticate|auth|oauth|verify|reset|password|token|download|upload|install|redirect|callback|consent|dashboard|profile|captcha)\b|注销|退出|登录|下载|支付|付款|确认|删除|注册/iu.test(path.replace(/[^\p{L}\p{N}]+/gu,' '));
  } catch { return false; }
}
