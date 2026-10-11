/**
 * Regression tests for context_status model resolution.
 *
 * Three live mis-sizings, none caught by anything:
 *   session B 2026-08-08  "126% of 200k" at a real ~25% of 1M
 *   session C  2026-08-22  read LOW against real usage — the reassuring direction
 *   session A 2026-08-30  "~97% of 200k · headroom ~5,400" at a real 20% of 1M
 *
 * Mechanism: readJsonl switches to lightweight parsing above 50MB, and those
 * entries carry only uuid/parentUuid/type plus the raw line — never
 * data.message. So on exactly the large, long-running sessions this tool serves,
 * the model was undeterminable by construction and the window fell back to an
 * assumption. The percentage and headroom derived from that assumption were
 * arbitrary, and "headroom ~5,400" is an instruction to truncate mid-task.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveModelFromEntries } from '../src/mcp-server/tools/context-status.js';

const parsed = (model, type = 'assistant') => ({ data: { type, message: { model } } });
// What lightweight mode actually produces: type + rawLine, no parsed message.
const light = (model, type = 'assistant') => ({
  data: { type },
  rawLine: JSON.stringify({ type, message: { role: 'assistant', model, content: [] } }),
});

describe('context_status model resolution', () => {
  it('reads the model from parsed entries', () => {
    assert.equal(resolveModelFromEntries([parsed('claude-opus-5')]), 'claude-opus-5');
  });

  it('reads the model from LIGHTWEIGHT entries, which carry only a raw line', () => {
    // The failing case. Before the fix this returned null on every file >50MB.
    assert.equal(resolveModelFromEntries([light('claude-sonnet-5')]), 'claude-sonnet-5');
  });

  it('takes the most recent turn when the model changed mid-session', () => {
    assert.equal(
      resolveModelFromEntries([light('claude-sonnet-5'), light('claude-opus-5')]),
      'claude-opus-5',
    );
  });

  it('resolves from orphaned turns when the live chain names no model', () => {
    // One session: 52 live messages against 30,604 orphaned. A session's model does
    // not change because its chain was trimmed.
    const entries = [light('claude-opus-5'), { data: { type: 'user' } }];
    assert.equal(resolveModelFromEntries(entries), 'claude-opus-5');
  });

  it('ignores non-assistant lines that happen to carry a model field', () => {
    // Resolving a session to a model that never produced its turns mis-sizes the
    // window in the other direction.
    const entries = [
      light('claude-opus-5'),
      { data: { type: 'user' }, rawLine: '{"type":"user","message":{"model":"claude-haiku-4-5"}}' },
    ];
    assert.equal(resolveModelFromEntries(entries), 'claude-opus-5');
  });

  it('ignores synthetic model markers', () => {
    const entries = [light('claude-opus-5'), light('<synthetic>')];
    assert.equal(resolveModelFromEntries(entries), 'claude-opus-5');
  });

  it('returns null when genuinely undeterminable, rather than a guess', () => {
    // null is what suppresses the percentage and headroom downstream. Returning
    // a plausible default here is exactly the defect.
    assert.equal(resolveModelFromEntries([{ data: { type: 'user' } }]), null);
    assert.equal(resolveModelFromEntries([]), null);
    assert.equal(resolveModelFromEntries(null), null);
  });
});
