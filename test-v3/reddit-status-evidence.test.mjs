import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRedditEvidence as classify } from '../scripts/reddit-status-evidence.mjs';

test('Reddit status reads distinguish required password reset, explicit restrictions, and generic advice', () => {
  const check = (text) => classify({ source: 'official-alert', text });
  assert.equal(check('You must reset your password before continuing.'), 'SECURITY_PASSWORD_RESET_REQUIRED');
  assert.equal(check('Reset your password to unlock your account.'), 'SECURITY_PASSWORD_RESET_REQUIRED');
  assert.equal(check('For better security, we recommend changing your password.'), 'NO_CLASSIFIABLE_SIGNAL');
  assert.equal(check('Your account has been permanently suspended.'), 'ACCOUNT_RESTRICTED');
  assert.equal(check('You have been banned from this community.'), 'COMMUNITY_WRITE_RESTRICTED');
  assert.equal(check('Your account is locked for suspicious activity.'), 'ACCOUNT_SECURITY_LOCKED');
  assert.equal(classify({ source: 'untrusted-post-text', text: 'You must reset your password.' }), 'NO_CLASSIFIABLE_SIGNAL');
});

test('cooldowns and one-link visibility differences do not imply a shadowban', () => {
  assert.equal(classify({ source: 'authorized-action-response', status: 429 }), 'ACTION_COOLDOWN_OBSERVED');
  assert.equal(classify({ source: 'official-alert', text: 'You’re doing that too much.' }), 'ACTION_COOLDOWN_OBSERVED');
  assert.equal(classify({ source: 'permalink-comparison', status: 403, authorVisible: true, publicVisible: false }), 'ACCESS_UNVERIFIED');
  assert.equal(classify({ source: 'permalink-comparison', authorVisible: true, publicVisible: false }), 'PUBLIC_VISIBILITY_DIFFERENCE');
  assert.equal(classify({ source: 'permalink-comparison', authorVisible: true, publicVisible: false, moderation: 'in-review' }), 'CONTENT_MODERATION_OBSERVED');
  assert.equal(classify({ source: 'permalink-comparison', authorVisible: true, publicVisible: true }), 'PUBLIC_VISIBILITY_CONFIRMED_FOR_ITEM');
  assert.equal(classify({ source: 'feed-engagement', score: 0, status: 404 }), 'NO_CLASSIFIABLE_SIGNAL');
});
