// Classify a specific observation, never an inferred profile from traffic or
// engagement. Caller supplies only already-authorized, relevant evidence.
export function classifyRedditEvidence({ source, text = '', status, authorVisible, publicVisible, moderation } = {}) {
  const visibleText = typeof text === 'string' ? text.replace(/[’‘]/gu, "'").replace(/\s+/gu, ' ').trim().slice(0, 1200) : '';
  if (source === 'official-alert') {
    const optional = /\b(?:optional|suggested|recommend(?:ed)?|you (?:may|can) choose to)\b/iu.test(visibleText);
    const mandatoryPassword = /(?:reset|change) (?:your|the) password.{0,80}(?:required|to (?:continue|unlock))|(?:required|must|can(?:not|'t) (?:continue|access).{0,35}until).{0,60}(?:reset|change).{0,30}password/iu.test(visibleText);
    if (!optional && mandatoryPassword) return 'SECURITY_PASSWORD_RESET_REQUIRED';
    if (/your (?:reddit )?account (?:has been|is) (?:temporarily |permanently )?(?:banned|suspended)/iu.test(visibleText)) return 'ACCOUNT_RESTRICTED';
    if (/your (?:reddit )?account (?:has been|is) locked/iu.test(visibleText)) return 'ACCOUNT_SECURITY_LOCKED';
    if (/you (?:are|have been) banned from (?:this )?(?:community|subreddit|r\/)/iu.test(visibleText)) return 'COMMUNITY_WRITE_RESTRICTED';
  }
  if (source === 'official-alert' || source === 'authorized-action-response') {
    if (status === 429 || /(?:you're doing that too much|you are doing that too much|try again in \d+ (?:seconds?|minutes?|hours?))/iu.test(visibleText)) return 'ACTION_COOLDOWN_OBSERVED';
    if (status === 401 || status === 403 || /(?:verify you(?:'re| are) human|captcha|log in to continue)/iu.test(visibleText)) return 'ACCESS_UNVERIFIED';
  }
  if (source === 'permalink-comparison') {
    if (moderation === 'in-review' || moderation === 'removed') return 'CONTENT_MODERATION_OBSERVED';
    if (status === 401 || status === 403) return 'ACCESS_UNVERIFIED';
    if (authorVisible === true && publicVisible === false) return 'PUBLIC_VISIBILITY_DIFFERENCE';
    if (authorVisible === true && publicVisible === true) return 'PUBLIC_VISIBILITY_CONFIRMED_FOR_ITEM';
  }
  return 'NO_CLASSIFIABLE_SIGNAL';
}
