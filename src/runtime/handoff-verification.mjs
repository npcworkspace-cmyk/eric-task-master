// Read-only coarse gate. No challenge frame introspection, clicks, reloads,
// credential handling, access-control workarounds or provider-specific tokens.
export function handoffBarrier(page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    if ([401, 403, 429, 451].includes(nav?.responseStatus)) return 'access-denied';
    const headings = document.querySelectorAll('h1,h2,[role="heading"]');
    for (let index = 0; index < Math.min(headings.length, 16); index++) {
      const heading = headings[index];
      if (heading.closest('article,[role="article"],blockquote,pre') ||
          !heading.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const text = heading.innerText.trim().replace(/\s+/gu, ' ');
      if (/^(access denied|too many requests|request blocked|verify your account|验证您的账号|访问被拒绝|请求过多)[.!。]?$/iu.test(text)) {
        return 'access-denied';
      }
      if (/^(verify (that )?you are human|verify you are a human|confirm you are human|prove you're not a robot|请验证您是真人|请确认您不是机器人)[.!。]?$/iu.test(text)) {
        return 'human-verification';
      }
    }
    return null;
  });
}
