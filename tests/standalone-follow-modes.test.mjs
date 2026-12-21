import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFollowTarget } from '../src/core/session-tracker.mjs';

test('followMode=view strictly follows latestViewed and ignores background transcript writes', () => {
  const sessions = [
    { conversationId: 'A-bg', title: 'Background Writer', mtimeMs: 9000, lastViewMs: 1000, latestReqTsMs: 9000 },
    { conversationId: 'B-view', title: 'User Clicked', mtimeMs: 2000, lastViewMs: 5000, latestReqTsMs: 2000 },
    { conversationId: 'C-done', title: 'Just Finished', mtimeMs: 8000, lastViewMs: 3000, latestReqTsMs: 8500 },
  ];
  const res = resolveFollowTarget({ mode: 'view', sessions });
  assert.equal(res.conversationId, 'B-view');
  assert.equal(res.effectiveMode, 'view');
  assert.equal(res.degraded, false);
});

test('followMode=recent strictly follows newest activity ignoring older user view', () => {
  const sessions = [
    { conversationId: 'A-bg', title: 'Background Writer', mtimeMs: 9000, lastViewMs: 1000, latestReqTsMs: 9000 },
    { conversationId: 'B-view', title: 'User Clicked', mtimeMs: 2000, lastViewMs: 99999, latestReqTsMs: 2000 },
    { conversationId: 'C-done', title: 'Just Finished', mtimeMs: 8000, lastViewMs: 3000, latestReqTsMs: 9500 },
  ];
  const res = resolveFollowTarget({ mode: 'recent', sessions });
  assert.equal(res.conversationId, 'C-done');
  assert.equal(res.effectiveMode, 'recent');
  assert.equal(res.degraded, false);
});

test('followMode=view explicitly degrades to recent when view signals are missing', () => {
  const sessions = [
    { conversationId: 'A-bg', mtimeMs: 5000, lastViewMs: 0 },
    { conversationId: 'B-other', mtimeMs: 8000, lastViewMs: 0 },
  ];
  const res = resolveFollowTarget({ mode: 'view', sessions });
  assert.equal(res.conversationId, 'B-other');
  assert.equal(res.effectiveMode, 'recent');
  assert.equal(res.degraded, true);
  assert.equal(res.degradeReason, 'view_signal_unavailable');
});

test('followMode=pin locks target and never jumps silently when pinned file is deleted', () => {
  const sessions = [
    { conversationId: 'A-bg', mtimeMs: 9000, lastViewMs: 9000 },
  ];
  const res = resolveFollowTarget({ mode: 'pin', pinnedId: 'Z-deleted', sessions });
  assert.equal(res.conversationId, 'Z-deleted');
  assert.equal(res.effectiveMode, 'pin');
  assert.equal(res.missingPinned, true);
});
