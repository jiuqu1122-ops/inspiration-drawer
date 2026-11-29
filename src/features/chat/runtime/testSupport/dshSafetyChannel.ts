import { Channel } from '@tauri-apps/api/core';
import { createDshTestTransport, DshTestChannel } from './dshTestTransport';

/** Deliver the simulated Rust coordinator's frames through the installed Tauri Channel.
 * Replay each packet's JSON at a fresh channel index so the product must deduplicate it. */
export function createSafetyChannel(options: Parameters<typeof createDshTestTransport>[0]) {
  const native = createDshTestTransport(options);
  return async (command: string, args: Parameters<typeof native.invoke>[1] = {}) => {
    if (command !== 'desktop_dsh_turn') return native.invoke(command, args);
    const channel = args.events;
    if (!(channel instanceof Channel)) throw new Error('Expected the native Tauri Channel');
    const host = window as unknown as { __TAURI_INTERNALS__: { runCallback(id: number, packet: unknown): void } };
    let index = 0;
    const events = new DshTestChannel(message => {
      for (let copy = 0; copy < 2; copy++) {
        host.__TAURI_INTERNALS__.runCallback(channel.id, { index: index++, message: structuredClone(message) });
      }
    });
    try {
      return await native.invoke(command, { ...args, events });
    } finally {
      host.__TAURI_INTERNALS__.runCallback(channel.id, { index, end: true });
    }
  };
}
