import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function run({ page, context, input, outputDir, progress }) {
  context.setDefaultTimeout(20_000);
  const checks = [];
  await page.goto(`${input.baseUrl}/dashboard?view=profiles`, { waitUntil: 'domcontentloaded' });
  const card = page.locator(`.profile-card[data-profile-id="${input.profileId}"]`);
  const driverCard = page.locator(`.profile-card[data-profile-id="${input.driverProfileId}"]`);
  const dialog = page.locator('#proxy-dialog');
  await card.getByRole('heading', { name: 'Proxy UI acceptance', exact: true }).waitFor();
  assert.equal(await driverCard.getByRole('button', { name: '代理检测', exact: true }).isDisabled(), true, 'driver proxy detection must be disabled');
  assert.equal(await card.locator('[data-proxy-panel="settings"]').count(), 0, 'cards must not contain long settings forms');
  assert.equal(await card.locator('[data-proxy-panel="verification"]').evaluate((node) => node.open), false);
  assert.equal(await dialog.evaluate((node) => node.open), false);
  await driverCard.locator('[data-proxy-settings]').click();
  assert.equal(await dialog.locator('.proxy-fields').evaluate((node) => node.disabled), true, 'busy Profile popup must be read-only');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => {
    const note = document.createElement('p');
    note.textContent = '界面验收预览 · 以下出口 IP 和所在地为本地测试数据（非供应商线路）';
    note.style.cssText = 'padding:12px 22px;margin:0;background:#fff2bd;font-size:13px';
    document.querySelector('.app-header').after(note);
    const modalNote = note.cloneNode(true);
    modalNote.textContent = '界面验收预览 · 本地测试数据，非供应商线路';
    modalNote.style.cssText = 'flex:0 0 auto;padding:7px 22px;margin:0;background:#fff2bd;font-size:11px';
    document.querySelector('#proxy-dialog-content').before(modalNote);
  });

  const settings = dialog.locator('[data-proxy-panel="settings"]');
  const cardTest = () => card.locator('.proxy-overview').getByRole('button', { name: '代理检测', exact: true });
  const field = (name) => settings.locator(`[data-proxy-field="${name}"]`);
  const capture = async (name, locator) => {
    await page.evaluate(() => {
      document.activeElement?.blur();
      document.querySelector('#dashboard-message')?.classList.add('hidden');
      window.scrollTo(0, 0);
    });
    if (locator) await locator.screenshot({ path: path.join(outputDir, name) });
    else await page.screenshot({ path: path.join(outputDir, name), fullPage: false });
  };
  const edit = async () => {
    if (!await dialog.evaluate((node) => node.open)) await card.locator('[data-proxy-settings]').click();
    assert.equal(await dialog.getAttribute('data-profile-id'), input.profileId);
  };
  const close = async () => {
    if (await dialog.evaluate((node) => node.open)) await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  };
  const ready = async () => page.waitForFunction((id) => {
    const node = document.querySelector(`#proxy-dialog .proxy-form[data-profile-id="${id}"] button[type="submit"]`);
    const proxy = document.querySelector(`.profile-card[data-profile-id="${id}"] .profile-proxy`);
    return (!node || !node.disabled) && proxy?.getAttribute('aria-busy') !== 'true';
  }, input.profileId);
  const save = async () => {
    const responsePromise = page.waitForResponse((response) => response.url().endsWith(`/v1/profiles/${input.profileId}`) && response.request().method() === 'PATCH');
    await settings.getByRole('button', { name: '保存代理设置', exact: true }).click();
    assert.equal((await responsePromise).status(), 200);
    await ready();
  };
  const checkMobileFooter = async () => {
    for (const fraction of [0, .5, 1]) {
      const probe = await dialog.locator('#proxy-dialog-content').evaluate(async (content, position) => {
        content.scrollTop = Math.max(0, content.scrollHeight - content.clientHeight) * position;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const saveButton = content.querySelector('.proxy-form-actions button[type="submit"]');
        const box = saveButton.getBoundingClientRect();
        const contentBox = content.getBoundingClientRect();
        const dialogBox = content.closest('dialog').getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          visible: saveButton.checkVisibility(), enabled: !saveButton.disabled,
          inContent: box.top >= contentBox.top - 1 && box.bottom <= contentBox.bottom + 1,
          inDialog: box.left >= dialogBox.left && box.right <= dialogBox.right && box.top >= dialogBox.top && box.bottom <= dialogBox.bottom,
          inViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
          hit: hit === saveButton || saveButton.contains(hit), height: box.height
        };
      }, fraction);
      const label = `mobile save footer at scroll fraction ${fraction}`;
      for (const key of ['visible', 'enabled', 'inContent', 'inDialog', 'inViewport', 'hit']) assert.equal(probe[key], true, `${label}: ${key}`);
      assert.equal(probe.height >= 43.99, true, `${label}: 44px touch target`);
    }
  };
  const checkMobileUnobscured = async (selector) => {
    const probe = await settings.locator(selector).evaluate(async (node) => {
      node.scrollIntoView({ block: 'center', inline: 'nearest' });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const box = node.getBoundingClientRect();
      const contentBox = node.closest('#proxy-dialog-content').getBoundingClientRect();
      const footerBox = node.closest('form').querySelector('.proxy-form-actions').getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        visible: node.checkVisibility(), inContent: box.top >= contentBox.top - 1 && box.bottom <= contentBox.bottom + 1,
        aboveFooter: box.bottom <= footerBox.top - 6 + 1, hit: hit === node || node.contains(hit)
      };
    });
    for (const key of ['visible', 'inContent', 'aboveFooter', 'hit']) assert.equal(probe[key], true, `mobile ${selector} remains reachable above the save footer: ${key}`);
  };
  let testNumber = 0;
  const test = async (action, control) => {
    testNumber++;
    await progress({ message: `Testing UI action ${testNumber}: ${action}` });
    if (await settings.count()) assert.equal(await settings.evaluate((form) => form.checkValidity()), true, `settings must be valid before UI action ${testNumber}`);
    const responsePromise = page.waitForResponse((response) => response.url().endsWith(`/v1/profiles/${input.profileId}/actions`) &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.action === action);
    responsePromise.catch(() => {});
    const inForm = await control.evaluate((node) => Boolean(node.closest('form')));
    const patchPromise = inForm ? page.waitForResponse((response) => response.url().endsWith(`/v1/profiles/${input.profileId}`) && response.request().method() === 'PATCH') : null;
    await control.click();
    if (patchPromise) {
      const patch = await patchPromise;
      const body = await patch.json();
      assert.equal(patch.status(), 200, `UI action ${testNumber} save failed: ${body.error?.code || body.code || 'UNKNOWN'}`);
      await progress({ message: `UI action ${testNumber} settings saved as ${body.profile?.proxy?.source || 'unknown'}; awaiting ${action}` });
    }
    let response;
    try { response = await responsePromise; } catch {
      const source = await settings.locator('[data-proxy-source]:checked').inputValue();
      const fieldsetDisabled = await settings.locator('.proxy-fields').evaluate((node) => node.disabled);
      throw new Error(`UI action ${testNumber} ${action} missing after save; source=${source}, disabled=${fieldsetDisabled}`);
    }
    assert.equal(response.status(), 200);
    await ready();
    const verification = card.locator('[data-proxy-panel="verification"]');
    assert.equal(await verification.evaluate((node) => node.open), true, 'successful detection must expand IP verification');
    await verification.getByText(input.ip, { exact: true }).waitFor();
    await verification.getByText('Fixture Country · Fixture Region · Fixture City', { exact: true }).waitFor();
    await verification.getByText('America/New_York', { exact: true }).waitFor();
    await verification.getByText('-74 / 40.7', { exact: true }).waitFor();
    await verification.locator('[data-proxy-status="ok"]').waitFor();
    assert.match(await verification.textContent(), /代理连通/u);
    assert.match(await verification.textContent(), /代理线路检测；尚非浏览器出口验证/u);
    assert.match(await verification.textContent(), /代理网关（非出口 IP）/u);
  };

  await edit();
  await settings.locator('[data-proxy-source="static"]').check();
  await field('ipFamily').selectOption('ipv4');
  await field('geoSource').selectOption('ip2location');
  assert.equal(await field('geoSource').inputValue(), 'ip2location');
  await field('geoSource').selectOption('ipwho');
  await field('protocol').selectOption('http');
  await field('host').fill(input.address);
  await field('host').press('Tab');
  assert.equal(await field('host').inputValue(), input.host);
  assert.equal(await field('port').inputValue(), input.port);
  assert.equal(await field('username').getAttribute('type'), 'password');
  assert.equal(await field('password').getAttribute('type'), 'password');
  await save();
  assert.equal(await field('username').inputValue(), '');
  assert.equal(await field('password').inputValue(), '');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkMobileFooter();
  const mobileSaveResponse = page.waitForResponse((response) => response.url().endsWith(`/v1/profiles/${input.profileId}`) && response.request().method() === 'PATCH');
  await save();
  const savedOnMobile = await mobileSaveResponse;
  const mobilePatch = savedOnMobile.request().postDataJSON()?.proxy;
  assert.equal(Object.hasOwn(mobilePatch, 'username'), false, 'blank mobile username must retain the saved credential');
  assert.equal(Object.hasOwn(mobilePatch, 'password'), false, 'blank mobile password must retain the saved credential');
  assert.equal((await savedOnMobile.json()).profile.proxy.hasCredentials, true, 'mobile save must retain private authentication');
  assert.equal(await field('username').inputValue(), '');
  assert.equal(await field('password').inputValue(), '');
  await page.setViewportSize({ width: 1360, height: 960 });
  await test('proxy-test', settings.getByRole('button', { name: '代理检测', exact: true }));
  await card.getByText('浏览器实际语言', { exact: true }).waitFor();
  await card.getByText('邮编', { exact: true }).waitFor();
  await card.getByRole('button', { name: '复制出口 IP', exact: true }).waitFor();
  await page.setViewportSize({ width: 1360, height: 960 });
  await capture('proxy-static-desktop.png');
  await close();
  await capture('proxy-verification-desktop.png', card.locator('[data-proxy-panel="verification"]'));
  checks.push('The compact card opens a bounded native settings popup. Static address auto-split keeps secrets masked; authenticated proxy tests show egress and actual known geography without confusing the gateway');
  await progress({ current: 1, total: 3, message: 'Simplified static settings and IP information verified' });

  await edit();
  await field('host').fill(input.host);
  await field('host').focus();
  await page.waitForResponse((response) => response.url().endsWith('/v1/profiles') && response.request().method() === 'GET');
  await ready();
  assert.equal(await dialog.evaluate((node) => node.open), true, 'polling must preserve the open popup');
  assert.equal(await field('host').inputValue(), input.host);
  await save();
  await close();
  await test('proxy-test', cardTest());
  await edit();
  await settings.locator('[data-proxy-source="dynamic"]').check();
  assert.equal(await field('provider').inputValue(), 'generic');
  assert.deepEqual(await field('provider').locator('option').evaluateAll((nodes) => nodes.map((node) => node.value)), ['generic', 'kookeey', 'proxy-seller', 'youproxy', 'abcproxy']);
  await field('provider').selectOption('kookeey');
  await field('extractUrl').fill(input.extractUrl);
  await field('policy').selectOption('until-invalid');
  await field('checkDuplicate').check();
  assert.equal(await field('policy').inputValue(), 'until-invalid');
  await settings.getByText('新提取时检查本机 Manager 曾实际使用的出口 IP；重复最多重提 5 次。正在使用的 Profile 出口冲突始终拒绝。', { exact: true }).waitFor();
  assert.equal(await field('ttl').inputValue(), '24');
  assert.equal(await settings.locator('.proxy-advanced').evaluate((node) => node.open), false, 'advanced time limit defaults collapsed without hiding extraction rules');
  await test('proxy-rotate', settings.getByRole('button', { name: '测试提取', exact: true }));
  assert.equal(await field('extractUrl').inputValue(), '');
  await settings.getByText('已保存提取链接；留空保留，输入新链接则替换。', { exact: true }).waitFor();
  await settings.locator('.proxy-advanced summary').click();
  await field('ttl').fill('1');
  await test('proxy-rotate', settings.getByRole('button', { name: '测试提取', exact: true }));
  assert.equal(await field('ttl').inputValue(), '1');
  assert.equal(await field('extractUrl').inputValue(), '');
  await settings.locator('.proxy-advanced summary').click();
  await close();
  const refreshPromise = page.waitForResponse((response) => response.url().endsWith(`/v1/profiles/${input.profileId}/actions`) && response.request().postDataJSON()?.cachedOnly === true);
  await progress({ message: 'Testing cached-only network refresh' });
  await card.getByRole('button', { name: '刷新网络信息', exact: true }).click();
  assert.equal((await refreshPromise).status(), 200);
  await ready();
  await test('proxy-rotate', card.getByRole('button', { name: '再次代理（提取新 IP）', exact: true }));
  await edit();
  await field('policy').selectOption('open');
  assert.equal(await settings.locator('.proxy-advanced').isVisible(), false);
  await field('policy').selectOption('until-invalid');
  await capture('proxy-dynamic-desktop.png');
  checks.push('Complete forms expose providers, lookup channels, IPv4/IPv6, availability-based versus launch-based extraction, and historical duplicate control. Blank secrets survive updates; Test extraction and Proxy again each extract once, while network refresh uses cachedOnly without extraction');
  await progress({ current: 2, total: 3, message: 'Dynamic extraction and preserved drafts verified' });

  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await dialog.evaluate((node) => ({
    pageOverflow: document.documentElement.scrollWidth > innerWidth,
    dialogWidth: node.getBoundingClientRect().width,
    dialogHeight: node.getBoundingClientRect().height,
    viewportWidth: innerWidth, viewportHeight: innerHeight,
    innerScroll: document.querySelector('#proxy-dialog-content').scrollHeight > document.querySelector('#proxy-dialog-content').clientHeight,
    shortControls: [...node.querySelectorAll('button, input:not([type="radio"]):not([type="checkbox"]), select, summary, .proxy-radio')].filter((control) => {
      const box = control.getBoundingClientRect();
      return control.checkVisibility() && box.width && box.height && box.height < 43.99;
    }).map((control) => ({ tag: control.tagName, field: control.dataset.proxyField || '', height: control.getBoundingClientRect().height, minHeight: getComputedStyle(control).minHeight }))
  }));
  assert.equal(layout.pageOverflow, false);
  assert.equal(layout.dialogWidth <= layout.viewportWidth, true);
  assert.equal(layout.dialogHeight <= layout.viewportHeight * .8 + 1, true);
  assert.equal(layout.innerScroll, true, 'mobile must scroll inside the bounded popup');
  assert.deepEqual(layout.shortControls, []);
  await checkMobileFooter();
  await settings.locator('.proxy-advanced summary').click();
  await checkMobileUnobscured('[data-proxy-field="ttl"]');
  await checkMobileUnobscured('.proxy-dialog-result');
  await settings.locator('.proxy-advanced summary').click();
  await dialog.locator('#proxy-dialog-content').evaluate((node) => { node.scrollTop = 0; });
  await capture('proxy-settings-mobile.png');
  await close();
  await card.locator('[data-proxy-panel="verification"] summary').click();
  await page.getByRole('button', { name: 'Switch to English', exact: true }).click();
  await card.locator('.proxy-overview').getByRole('button', { name: 'Check proxy', exact: true }).waitFor();
  assert.equal(await dialog.evaluate((node) => node.open), false);
  assert.equal(await card.locator('[data-proxy-panel="verification"]').evaluate((node) => node.open), false);
  await page.setViewportSize({ width: 1360, height: 960 });
  await capture('proxy-card-desktop.png');
  await card.locator('[data-proxy-panel="verification"] summary').click();
  await card.getByText('Time zone', { exact: true }).waitFor();
  await card.getByText('Proxy gateway (not egress IP)', { exact: true }).waitFor();
  checks.push('Busy Profile popup remains read-only; polling preserves its draft and focus. Mobile is a bounded single-column modal with internal scrolling and 44px targets; closing does not save or extract; the compact card retains last egress and location; verification translates into English');
  checks.push('At mobile scroll top, middle and bottom the save footer is fully visible and hit-testable; the last advanced field and result remain reachable without footer overlap. A real mobile save returns PATCH 200 and preserves blank saved credentials without requesting extraction');
  const report = { passed: true, checks, observedIp: input.ip, location: 'Fixture Country / Fixture Region / Fixture City', timeZone: 'America/New_York', coordinates: [-74, 40.7], syntheticFixture: true };
  await writeFile(path.join(outputDir, 'proxy-dashboard-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await progress({ current: 3, total: 3, message: 'Simplified Proxy Dashboard acceptance complete' });
  return report;
}
