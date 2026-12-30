import { describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import type { ChatMessage } from '../model/chatTypes';
import {
  completedMediaToolIsMissingVisibleResult,
  finalizeOrphanedStreamingChatMessage,
  missingMediaResultReason,
  normalizeCompletedRhinoNativeMessage,
  summarizeCompletedRhinoNativeCalls,
  summarizeCompletedVisibleToolCalls,
} from './chatVisibleToolCompletion';

const call = (
  toolName: string,
  status: ChatToolCall['status'],
  result: Record<string, unknown>,
): ChatToolCall => ({
  id: `call-${toolName}`,
  messageId: 'message-1',
  toolName,
  argumentsJson: '{}',
  resultJson: JSON.stringify(result),
  status,
  createdAt: 1,
});

describe('Rhino native completion display', () => {
  it('does not treat auxiliary workspace scripts as outstanding deliveries during verified native export', () => {
    const write = call('write', 'completed', { source: 'dsh-native', nativeTool: 'write', path: 'C:/work/analysis.py' });
    const pending = { native3dmExportPending: true, finalText: '已完成建模，交付 3DM 文件。' };
    const ask = '用 Rhino 按图建模，交付 3DM。';
    expect(summarizeCompletedVisibleToolCalls([write], ask, true, pending)).toBeNull();
    expect(summarizeCompletedVisibleToolCalls([write], ask, true)?.incomplete).toBe(true);
    expect(summarizeCompletedVisibleToolCalls([write], ask + '还需交付 PDF 文件。', true, pending)?.incomplete).toBe(true);
    expect(summarizeCompletedVisibleToolCalls([{ ...write, status: 'error' }], ask, true, pending)?.incomplete).toBe(true);
  });
  const progress = '\u6b63\u5728\u5efa\u7acb\u7f51\u683c... \u6309 Esc \u53d6\u6d88';

  it('replaces the screenshot progress line with a clear success receipt', () => {
    const command = call('rhino_native_run_command', 'completed', { source: 'rhino', documentId: 7, content: progress + '\r\n' });
    const result = summarizeCompletedRhinoNativeCalls([command]);
    expect(result).toContain('Rhino MCP \u6267\u884c\u5b8c\u6210');
    expect(result).toContain('run_command\uff1a\u5df2\u6267\u884c\u5b8c\u6210');
    expect(result).not.toContain('Esc');
    expect(command.resultJson).toContain(progress);
  });

  it('preserves meaningful output alongside the progress line and script output verbatim', () => {
    const command = call('rhino_native_run_command', 'completed', { content: progress + '\nCreated object 123.' });
    expect(summarizeCompletedRhinoNativeCalls([command])).toContain('Created object 123.');
    expect(summarizeCompletedRhinoNativeCalls([command])).not.toContain('Esc');
    const script = call('rhino_native_run_python', 'completed', { content: progress });
    expect(summarizeCompletedRhinoNativeCalls([script])).toContain(progress);
    const warning = call('rhino_native_run_command', 'completed', { content: 'Warning: mesh generation failed. Press Esc to cancel' });
    expect(summarizeCompletedRhinoNativeCalls([warning])).toContain('Warning:');
  });

  it('repairs saved summaries without changing receipts or statuses and is idempotent', () => {
    const command = call('rhino_native_run_command', 'completed', { content: progress });
    const message: ChatMessage = {
      id: 'assistant-rhino-completed', conversationId: 'rhino-chat', role: 'assistant',
      content: 'Rhino MCP \u6267\u884c\u5b8c\u6210\uff1a\n- rhino_native_run_command: ' + progress,
      status: 'completed', createdAt: 1, attachments: [], toolCalls: [command],
    };
    const repaired = normalizeCompletedRhinoNativeMessage(message);
    expect(repaired.content).not.toContain('Esc');
    expect(repaired.content).toContain('\u5df2\u6267\u884c\u5b8c\u6210');
    expect(repaired.toolCalls).toBe(message.toolCalls);
    expect(normalizeCompletedRhinoNativeMessage(repaired)).toBe(repaired);
    expect(normalizeCompletedRhinoNativeMessage({ ...message, status: 'error' }).content).toBe(message.content);
  });
});

describe('visible Chat tool completion', () => {
  it('treats completed generated media as the terminal user-visible result', () => {
    const summary = summarizeCompletedVisibleToolCalls([
      call('edit_image', 'completed', {
        media: [{ id: 'image-1', type: 'image', path: 'C:\\outputs\\image.png' }],
      }),
    ]);

    expect(summary).toEqual({
      content: '**生成完成**\n\n1 张图片已生成，结果已保留。',
      mediaCount: 1,
      fileCount: 0,
    });
  });

  it('does not hide a real tool failure behind a success summary', () => {
    expect(summarizeCompletedVisibleToolCalls([
      call('generate_image', 'error', {
        media: [{ id: 'partial', type: 'image', path: 'C:\\outputs\\partial.png' }],
      }),
    ])).toBeNull();
  });

  it('rejects a completed media tool that has no real media result', () => {
    const completedWithoutMedia = call('generate_image', 'completed', {
      message: '图片生成已完成',
      media: [],
    });

    expect(completedMediaToolIsMissingVisibleResult(completedWithoutMedia)).toBe(true);
    expect(summarizeCompletedVisibleToolCalls([completedWithoutMedia])).toBeNull();
  });

  it.each(['generate_image', 'edit_image', 'batch_image_operation', 'generate_image_variants'])(
    'keeps a pending %s receipt without inventing a delivery or marking the turn failed', name => {
      const receipt = {
        confirmationRequired: true, partial: true, failed: 0, media: [],
        pendingRequests: [{ index: 0, clientRequestId: 'job-a' }],
      };
      const waiting = call(name, 'completed', receipt);
      expect(completedMediaToolIsMissingVisibleResult(waiting)).toBe(false);
      const summary = summarizeCompletedVisibleToolCalls([waiting], '生成一张图', true);
      expect(summary).toEqual({ mediaCount: 0, fileCount: 0, content: '1 张待确认。', imageNotice: '1 张待确认。' });
      expect(summarizeCompletedVisibleToolCalls([waiting], '生成一张图并交付 PDF 文件', true,
        { requiredFileFormats: ['pdf'] })?.incomplete).toBe(true);
      for (const invalid of [{ failed: 1 }, { outputCounts: { failed: 1 } }, { cancelled: true },
        { pendingRequests: [{ index: 0, clientRequestId: ' ' }] }]) {
        expect(completedMediaToolIsMissingVisibleResult(call(name, 'completed', { ...receipt, ...invalid }))).toBe(true);
      }
    },
  );

  it('retains real failures alongside pending and delivered image slots', () => {
    const receipt = call('generate_image', 'completed', {
      partial: true, requestedCount: 3, succeeded: 1, failed: 1,
      pendingRequests: [{ index: 2, clientRequestId: 'job-c' }],
      media: [{ id: 'image-a', type: 'image', path: 'a.png' }],
    });
    const summary = summarizeCompletedVisibleToolCalls([receipt], '生成三张图', true);
    expect(summary?.incomplete).toBe(true);
    expect(summary?.content).toContain('已生成 1 张 · 1 张待确认 · 1 张失败');
  });

  it('keeps the first public image failure from a batch or variant receipt', () => {
    expect(missingMediaResultReason({
      failures: [{ error: '下载超时 token=example' }], results: [{ error: '次要原因' }],
    })).toBe('下载超时 token=[已隐藏]');
    expect(missingMediaResultReason({ results: [{}, { error: '图片源已过期' }] })).toBe('图片源已过期');
    expect(missingMediaResultReason({ error: 'signal is aborted without reason' })).toBe('已停止等待这一步的结果。');
    expect(missingMediaResultReason({ media: [] })).toContain('未返回有效');
  });

  it('deduplicates visible artifacts returned by multiple progress snapshots', () => {
    const summary = summarizeCompletedVisibleToolCalls([
      call('generate_image_variants', 'completed', {
        media: [
          { id: 'image-1', type: 'image', path: 'C:\\outputs\\one.png' },
          { id: 'image-1', type: 'image', path: 'C:\\outputs\\one.png' },
          { id: 'image-2', type: 'image', path: 'C:\\outputs\\two.png' },
        ],
      }),
    ]);

    expect(summary?.mediaCount).toBe(2);
    expect(summary?.content).toContain('2 张图片');
  });

  it('repairs a persisted streaming message after its visible result already completed', () => {
    const completedCall = call('edit_image', 'completed', {
      media: [{ id: 'image-1', type: 'image', path: 'C:\\outputs\\image.png' }],
    });
    const message: ChatMessage = {
      id: 'assistant-1',
      conversationId: 'conversation-1',
      role: 'assistant',
      content: '正在为你出图。',
      status: 'streaming',
      createdAt: 1,
      attachments: [],
      toolCalls: [completedCall],
      thinkingSteps: [{
        id: 'assistant-1:thinking:provider-status',
        type: 'context',
        title: '正在等待上游处理',
        status: 'running',
      }],
    };

    const repaired = finalizeOrphanedStreamingChatMessage(message, 5_000);
    expect(repaired.status).toBe('completed');
    expect(repaired.content).toContain('1 张图片已生成');
    expect(repaired.thinkingSteps).toEqual([]);
  });

  it.each([false, true])('restores only receipt-backed results after optimistic prose (partial=%s)', partial => {
    const failed = { ...call('create_file', 'running', {}), argumentsJson: '{"fileName":"missing.txt","format":"txt"}' };
    const saved = { ...call('create_file', 'completed', { files: [{ name:'done.txt', path:'C:/fixture/done.txt' }] }),
      id:'other', argumentsJson:'{"fileName":"done.txt","format":"txt"}' };
    const message: ChatMessage = { id:'assistant', conversationId:'test', role:'assistant', createdAt:1,
      content:'所有文件均已完成。', status:'streaming', attachments:[], toolCalls: partial ? [saved, failed] : [failed] };
    const restored = finalizeOrphanedStreamingChatMessage(message, 100);
    expect(restored.status).toBe('error');
    expect(restored.content).toContain('missing.txt');
    expect(restored.content).not.toContain(message.content);
    expect(restored.toolCalls.find(c => c.id === failed.id)?.status).toBe('error');
  });

  it('marks pending Rhino tool calls as interrupted when recovering a streaming message', () => {
    const running = { ...call('rhino_native_run_python', 'running', {}), resultJson: null };
    const awaiting = { ...call('rhino_native_run_command', 'awaiting-approval', {}), resultJson: null };
    const message: ChatMessage = {
      id: 'assistant-rhino', conversationId: 'rhino-chat', role: 'assistant', content: '',
      status: 'streaming', createdAt: 1, attachments: [], toolCalls: [running, awaiting],
    };

    const repaired = finalizeOrphanedStreamingChatMessage(message, 5_000);

    expect(repaired.status).toBe('error');
    expect(repaired.toolCalls.map(value => value.status)).toEqual(['error', 'error']);
    expect(repaired.toolCalls.map(value => value.completedAt)).toEqual([5_000, 5_000]);
    expect(JSON.parse(repaired.toolCalls[0].resultJson || '{}').error).toContain('interrupted');
  });

  it('marks an orphaned request without a visible result as interrupted', () => {
    const message: ChatMessage = {
      id: 'assistant-1',
      conversationId: 'conversation-1',
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: 1,
      attachments: [],
      toolCalls: [],
    };
    const repaired = finalizeOrphanedStreamingChatMessage(message, 5_000);
    expect(repaired.status).toBe('error');
    expect(repaired.content).toContain('上次生成意外中断');
  });
});


describe('interrupted PPT generation', () => {
  it('preserves illustration results but does not label image-only output as a completed deck after restart', () => {
    const message = { id: 'ppt-assistant', conversationId: 'c', role: 'assistant', status: 'streaming', content: '', createdAt: 1,
      attachments: [], toolCalls: [call('generate_image', 'completed', { media: [{ id: 'ai-illustration', type: 'image', path: 'C:/fixture/image.png' }] })] } as ChatMessage;
    const restored = finalizeOrphanedStreamingChatMessage(message, 100, '制作产品展示PPT');
    expect(restored.status).toBe('error'); expect(restored.content).toContain('PPT 尚未生成可下载文件');
    expect(restored.toolCalls).toBe(message.toolCalls);
    const file = call('create_file', 'completed', { files: [{ id: 'file', path: 'C:/fixture/deck.pptx', format: 'pptx' }] });
    expect(finalizeOrphanedStreamingChatMessage({ ...message, toolCalls: [...message.toolCalls, file] }, 100, '制作PPT').status).toBe('completed');
  });
});


it('reports partial image output counts instead of claiming the whole request completed',()=>{
 const result=summarizeCompletedVisibleToolCalls([call('generate_image','completed',{requestedCount:6,succeeded:5,failed:1,partial:true,media:[{id:'fixture',type:'image',path:'C:/fixture/success.png'}]})]);
 expect(result?.incomplete).toBe(true);expect(result?.content).toContain('5/6');expect(result?.content).toContain('部分生成完成');
});
