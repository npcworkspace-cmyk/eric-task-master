import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

export async function readManagerConfig(filePath, { optional = false } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const config = JSON.parse(await readFile(filePath, 'utf8'));
      if (!config || typeof config.managerToken !== 'string' || config.managerToken.length < 32) {
        throw new Error('Local Manager configuration is incomplete');
      }
      return config;
    } catch (error) {
      // Only a missing candidate on the first lookup means "not installed".
      // A file that disappears during retries is still an error.
      if (optional && attempt === 0 && error.code === 'ENOENT') return null;
      if (attempt === 3) throw error;
      // External tools sometimes rewrite the small config in place. Tolerate
      // the short truncate/write interval without treating it as lost identity.
      await new Promise((resolve) => setTimeout(resolve, 25 * (2 ** attempt)));
    }
  }
}

export function managerStateId(stateInstanceId, stateDir) {
  if (typeof stateInstanceId !== 'string' || stateInstanceId.length < 16 || !stateDir) return null;
  const resolved = path.resolve(stateDir);
  const canonical = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return `state_${createHash('sha256').update(`${stateInstanceId}\0${canonical}`).digest('base64url').slice(0, 24)}`;
}

export function managerOwnershipProof(managerToken, manager, nonce) {
  if (typeof managerToken !== 'string' || managerToken.length < 32 ||
      typeof nonce !== 'string' || !/^[0-9A-Za-z_-]{16,128}$/u.test(nonce) ||
      typeof manager?.stateId !== 'string' || typeof manager.stateDirectoryId !== 'string' ||
      typeof manager.stateDirEffective !== 'string' || typeof manager.stateDirLogical !== 'string') return null;
  return createHmac('sha256', managerToken)
    .update(JSON.stringify(['eric-task-master:owner:v1', manager.stateId, manager.stateDirectoryId,
      manager.stateDirEffective, manager.stateDirLogical, manager.scope, manager.pid, nonce]))
    .digest('base64url');
}

export function managerRecoveryProof(managerToken, stateId, nonce, { force = false } = {}) {
  if (typeof managerToken !== 'string' || managerToken.length < 32 ||
      typeof stateId !== 'string' || !stateId || typeof nonce !== 'string' || nonce.length < 16) return null;
  return createHmac('sha256', managerToken)
    .update(`eric-task-master:state-recovery:v1\n${stateId}\n${nonce}\n${force ? 'contain' : 'idle'}`)
    .digest('base64url');
}
