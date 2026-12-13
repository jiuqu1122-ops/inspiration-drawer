import { describe, expect, it } from 'vitest';
import { evaluateLegacyActionPermission } from './permissionGate';

describe('operation permissions without a separate cost confirmation', () => {
  it.each([
    { tool: 'canvas_run_workflow', arguments: {} },
    { tool: 'canvas_run_text_agent', arguments: {} },
    { tool: 'canvas_create_generator', arguments: { autoRun: true } },
    { tool: 'canvas_create_media_tool', arguments: { autoRun: true } },
    { tool: 'canvas_create_design_pipeline', arguments: { autoRunAnalysis: true } },
    { tool: 'canvas_manage', arguments: { action: 'run_nodes' } },
  ])('keeps the metered risk of $tool but does not request fee approval', action => {
    expect(evaluateLegacyActionPermission(action, { approvalMode: 'ask' })).toEqual({
      riskLevel: 'costly', requiresConfirmation: false, reasons: ['risk:costly'],
    });
  });

  it.each([
    { tool: 'drawer_manage', arguments: { action: 'delete_items' } },
    { tool: 'canvas_manage', arguments: { action: 'clear_canvas' } },
    { tool: 'calendar_manage', arguments: { action: 'delete_schedule' } },
    { tool: 'app_navigate', arguments: { action: 'restart_service' } },
    { tool: 'drawer_apply_organization', arguments: {} },
    { tool: 'app_ui_interact', arguments: {} },
  ])('preserves required operation confirmation for $tool', action => {
    expect(evaluateLegacyActionPermission(action, { approvalMode: 'auto' })).toMatchObject({
      requiresConfirmation: true, reasons: expect.arrayContaining(['always-confirm']),
    });
  });

  it('preserves external-network approval and safe read behavior', () => {
    expect(evaluateLegacyActionPermission({ tool: 'app_navigate', arguments: { action: 'open_external_url' } }, { approvalMode: 'ask' }))
      .toMatchObject({ requiresConfirmation: true, riskLevel: 'external_network' });
    expect(evaluateLegacyActionPermission({ tool: 'canvas_get_context', arguments: {} }, { approvalMode: 'ask' }))
      .toMatchObject({ requiresConfirmation: false, riskLevel: 'read' });
  });
});
