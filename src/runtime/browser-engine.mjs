function browserError(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

export function chromeLaunchOptions(overrides = {}) {
  return {
    channel: 'chrome',
    // Stable Chrome's unified headless mode keeps even site-created popups
    // off the input desktop. A visible window is an explicit handoff choice.
    headless: true,
    chromiumSandbox: true,
    args: [],
    ignoreDefaultArgs: ['--disable-extensions'],
    ...overrides
  };
}

export async function registerBrowserSelectors(playwright) {
  const [{ registerFastReferenceSelector }, { registerAgentFrameSelector }] = await Promise.all([
    import('./fast-reference-selector.mjs'), import('./agent-frame-tools.mjs')
  ]);
  await Promise.all([registerFastReferenceSelector(playwright), registerAgentFrameSelector(playwright)]);
}

export async function launchChromeProfile(playwright, profile, overrides = {}) {
  if (!playwright?.chromium?.launchPersistentContext) {
    throw browserError('CHROME_UNAVAILABLE', 'The bundled Playwright runtime is unavailable');
  }
  if (typeof profile?.userDataDir !== 'string' || !profile.userDataDir) {
    throw browserError('PROFILE_PATH_UNAVAILABLE', 'The Chrome Profile path is unavailable');
  }
  try {
    await registerBrowserSelectors(playwright);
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
