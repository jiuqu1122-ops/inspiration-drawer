import { describe, expect, it, vi } from 'vitest';
import { createDshTestTransport, DshTestChannel } from './dshTestTransport';

const scope = { conversationId: 'test-chat', requestId: 'test-turn-1' };
const file = { id: 'file', name: 'create_file', arguments: '{}' };
const finish = { id: 'finish', name: 'finish_task', arguments: JSON.stringify({ summary: 'Everything was delivered.' }) };
const request = { requestId: scope.requestId, usageContext: 'chat', messages: [],
  tools: [file, finish].map(({ name }) => ({ type: 'function', function: { name } })) };

describe('DSH native test transport completion', () => {
  it('waits for all outputs and ends on the actual finish receipt, without another model receipt or ACK', async () => {
    const forward = vi.fn()
      .mockResolvedValueOnce({ content: '', toolCalls: [file] })
      .mockResolvedValueOnce({ content: '', toolCalls: [{ ...file, id: 'retry' }, finish] });
    const fallback = vi.fn();
    const transport = createDshTestTransport({ forward, fallback });
    const emit = vi.fn();
    const turn = transport.invoke('desktop_dsh_turn', { ...scope, request, events: new DshTestChannel(emit) });
    const reply = async (round: number, callId: string, output: unknown, isError = false) => {
      await vi.waitFor(() => expect(transport.pendingTools).toMatchObject([{ round, callId }]));
      expect(emit.mock.calls.filter(([frame]) => frame.type === 'local_done')).toHaveLength(0);
      await transport.invoke('desktop_dsh_tool_result', { ...scope, round, callId, isError, output });
    };
    await reply(1, 'file', { error: 'disk full' }, true);
    await reply(2, 'retry', { error: 'disk full' }, true);
    const summary = 'No report was written. Disk full.';
    await reply(2, 'finish', { summary });
    expect(await turn).toEqual({ requestId: `${scope.requestId}.dsh-r2`, completionSource: 'product', content: summary, toolCalls: [] });
    expect(emit.mock.calls.map(([frame]) => frame.type)).toEqual(['steering_ready', 'round', 'tool', 'round', 'tool', 'tool', 'local_done']);
    expect(emit).toHaveBeenLastCalledWith({ type: 'local_done', requestId: scope.requestId, round: 2, summary });
    expect(forward).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
    expect(transport.pendingTools).toEqual([]);
  });

  it.each([{ summary: ' ' }, { summary: 'ok', approved: true }, { summary: '字'.repeat(11_000) }])(
    'rejects an invalid finish receipt without a local completion', async output => {
      const forward = vi.fn().mockResolvedValue({ content: '', toolCalls: [finish] });
      const transport = createDshTestTransport({ forward, fallback: vi.fn() });
      const emit = vi.fn();
      const turn = transport.invoke('desktop_dsh_turn', { ...scope, request, events: new DshTestChannel(emit) });
      await vi.waitFor(() => expect(transport.pendingTools).toMatchObject([{ callId: finish.id }]));
      await transport.invoke('desktop_dsh_tool_result', { ...scope, round: 1, callId: finish.id, output, isError: false });
      await expect(turn).rejects.toThrow();
      expect(emit.mock.calls.map(([frame]) => frame.type)).toEqual(['steering_ready', 'round', 'tool']);
      expect(forward).toHaveBeenCalledTimes(1);
    });

  it('passes a failed finish receipt back to the model instead of accepting its summary', async () => {
    const forward = vi.fn()
      .mockResolvedValueOnce({ content: '', toolCalls: [finish] })
      .mockResolvedValueOnce({ content: 'I still need more information.', toolCalls: [] });
    const transport = createDshTestTransport({ forward, fallback: vi.fn() });
    const emit = vi.fn();
    const turn = transport.invoke('desktop_dsh_turn', { ...scope, request, events: new DshTestChannel(emit) });
    await vi.waitFor(() => expect(transport.pendingTools).toMatchObject([{ callId: finish.id }]));
    const output = { summary: 'Unverified.' };
    await transport.invoke('desktop_dsh_tool_result', { ...scope, round: 1, callId: finish.id, output, isError: true });
    expect(await turn).toEqual({ requestId: `${scope.requestId}.dsh-r2`, content: 'I still need more information.', toolCalls: [] });
    expect(forward.mock.calls[1][0].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: finish.id,
      content: JSON.stringify({ isError: true, output }) });
    expect(emit.mock.calls.map(([frame]) => frame.type)).toEqual(['steering_ready', 'round', 'tool', 'round']);
  });

  it.each([[finish, file], [file, { ...finish, arguments: '{"summary":"ok","approved":true}' }]])(
    'rejects an invalid completion declaration before dispatching any sibling', async (first, second) => {
      const forward = vi.fn().mockResolvedValueOnce({ content: '', toolCalls: [first, second] });
      const transport = createDshTestTransport({ forward, fallback: vi.fn() });
      const emit = vi.fn();
      await expect(transport.invoke('desktop_dsh_turn', { ...scope, request, events: new DshTestChannel(emit) })).rejects.toThrow();
      expect(emit.mock.calls.map(([frame]) => frame.type)).toEqual(['steering_ready', 'round']);
      expect(transport.pendingTools).toEqual([]);
    });
});
