import { fingerprint } from '../../src/lib/operations-contracts.mjs';

export function pageReceipt(commandId, url, text = 'verified') {
  const page = { pageId: 'A', pageVersion: '1:doc:1' };
  return {
    ...page, commandId, status: 'confirmed', operationStatus: 'running', url,
    result: { actions: [{ actionId: 'nav', status: 'confirmed' }, { actionId: 'read', text }] },
    readProof: { ...page, actionId: 'read', outcome: 'verified', origin: new URL(url).origin, urlHash: fingerprint(url) }
  };
}
