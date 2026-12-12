function browserError(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

export function chromeLaunchOptions(overrides = {}) {
  return {
    channel: 'chrome',
    headless: false,
    chromiumSandbox: true,
    args: ['--start-minimized'],
    ignoreDefaultArgs: ['--disable-extensions'],
    ...overrides
  };
}

export async function launchChromeProfile(playwright, profile, overrides = {}) {
  if (!playwright?.chromium?.launchPersistentContext) {
    throw browserError('CHROME_UNAVAILABLE', 'The bundled Playwright runtime is unavailable');
  }
  if (typeof profile?.userDataDir !== 'string' || !profile.userDataDir) {
    throw browserError('PROFILE_PATH_UNAVAILABLE', 'The Chrome Profile path is unavailable');
  }
  try {
    const [{ registerFastReferenceSelector }, { registerAgentFrameSelector }] = await Promise.all([
      import('./fast-reference-selector.mjs'), import('./agent-frame-tools.mjs')
    ]);
    await Promise.all([registerFastReferenceSelector(playwright), registerAgentFrameSelector(playwright)]);
    return await playwright.chromium.launchPersistentContext(
      profile.userDataDir,
      chromeLaunchOptions(overrides)
    );
  } catch (cause) {
    throw browserError(
      'CHROME_LAUNCH_FAILED',
      'Stable Google Chrome could not open this Task Master Profile',
      cause
    );
  }
}
