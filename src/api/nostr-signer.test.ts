import { waitForSignerHandshake } from './nostr-signer.js';
import { MemoryPool } from '../testing/memory-relay.js';
import type { SimplePool } from 'nostr-tools';

describe('waitForSignerHandshake', () => {
  it('stops waiting, and closes its subscription, when aborted', async () => {
    const pool = new MemoryPool();
    const abort = new AbortController();
    const waiting = waitForSignerHandshake(
      pool as unknown as SimplePool,
      ['wss://relay.test'],
      new Uint8Array(32).fill(1),
      'a'.repeat(64),
      'secret',
      90_000,
      abort.signal
    );
    expect(pool.openSubscriptions()).toBe(1);
    abort.abort();
    await expect(waiting).rejects.toThrow('Cancelled');
    expect(pool.openSubscriptions()).toBe(0);
  });

  it('rejects at once when already aborted', async () => {
    const pool = new MemoryPool();
    const abort = new AbortController();
    abort.abort();
    await expect(
      waitForSignerHandshake(
        pool as unknown as SimplePool,
        ['wss://relay.test'],
        new Uint8Array(32).fill(1),
        'a'.repeat(64),
        'secret',
        90_000,
        abort.signal
      )
    ).rejects.toThrow('Cancelled');
    expect(pool.openSubscriptions()).toBe(0);
  });
});
