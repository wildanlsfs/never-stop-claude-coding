import { describe, expect, it } from 'vitest';
import { simplify } from '../src/web/sessions.js';

describe('chat: messages queued while Claude is busy', () => {
  it('shows an enqueued message as queued', () => {
    const m = simplify({ type: 'queue-operation', operation: 'enqueue', timestamp: 't1', content: 'tambah test juga' });
    expect(m?.queued).toBe(true);
    expect(m?.blocks[0].text).toBe('tambah test juga');
  });
  it('shows the absorbed message as a normal user message', () => {
    const m = simplify({ type: 'attachment', uuid: 'u1', attachment: { type: 'queued_command', prompt: 'tambah test juga', origin: { kind: 'human' }, timestamp: 't2' } });
    expect(m?.role).toBe('user');
    expect(m?.queued).toBeUndefined();
    expect(m?.blocks[0].text).toBe('tambah test juga');
  });
  it('ignores queued system notifications', () => {
    expect(simplify({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>x</task-notification>' })).toBeNull();
    expect(simplify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'hi', origin: { kind: 'task-notification' } } })).toBeNull();
  });
  it('marks withdrawn messages as cancelled and ignores dequeue / absorbed removals', () => {
    expect(simplify({ type: 'queue-operation', operation: 'popAll', content: 'x' })?.cancel).toBe(true);
    expect(simplify({ type: 'queue-operation', operation: 'remove', content: 'x' })?.cancel).toBe(true);
    expect(simplify({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: 'x' })).toBeNull();
    expect(simplify({ type: 'queue-operation', operation: 'dequeue' })).toBeNull();
  });
});
