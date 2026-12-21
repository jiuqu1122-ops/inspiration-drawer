import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { keyshotInstallSummary, keyshotProbeSummary } from './keyshotSettings';
import { McpConnectionDetails } from './WorkbenchMcpSettings';

describe('KeyShot settings', () => {
  it('reports service, application and scene independently without assuming success from incomplete data', () => {
    const service = keyshotProbeSummary({ ok: true });
    expect(service).toContain('MCP 服务可用');
    expect(service).toContain('KeyShot 应用未核实');
    expect(service).toContain('场景未核实');
    const partial = keyshotProbeSummary({ ok: true, application: true, scene: false, message: 'WinError 10013' });
    expect(partial).toContain('KeyShot 应用已响应');
    expect(partial).toContain('场景未核实');
    expect(partial).toContain('WinError 10013');
    expect(keyshotProbeSummary({ ok: false, application: true, scene: true })).not.toContain('场景可读');
    expect(keyshotProbeSummary({ ok: true, application: true, scene: true })).toContain('场景可读');
  });

  it('replaces the initial unverified notice when an explicit test result is present', () => {
    const html = renderToStaticMarkup(<McpConnectionDetails builtin state="connected" hasResult />);
    expect(html).not.toContain('通信尚未核实');
  });

  it('distinguishes an available MCP Files script from a confirmed connection and checks the scene independently', () => {
    const html = renderToStaticMarkup(<McpConnectionDetails builtin state="connected" localScript />);
    expect(html).toMatch(/只需运行 MCP Files.*无需同时启动 MCP start/);
    expect(html).not.toContain('已确认 MCP Files');
    expect(keyshotProbeSummary({ ok: true, application: true, scene: true }, true)).not.toContain('已确认 MCP Files');
    expect(keyshotProbeSummary({ ok: true, localFiles: true, application: false }, true)).not.toContain('已确认 MCP Files');
    const partial = keyshotProbeSummary({ ok: true, application: true, localFiles: true, scene: false }, true);
    expect(partial).toMatch(/已确认 MCP Files.*场景未核实/);
    expect(partial).not.toContain('MCP stop');
    expect(keyshotProbeSummary({ ok: true, application: true, localFiles: true, scene: true }, true))
      .toMatch(/已确认 MCP Files.*场景可读/);
  });

  it('prioritizes the local bridge only for packages that contain it, including an upgraded installation', () => {
    for (const copied of [0, 1, 3]) {
      const guide = keyshotInstallSummary({ copied, localScript: true });
      expect(guide).toMatch(/只需运行 MCP Files.*无需同时启动 MCP start/);
      expect(guide).not.toContain('运行 MCP start');
    }
    expect(keyshotInstallSummary({ copied: 1, retainedStart: true, localScript: true }))
      .toMatch(/已保留.*只需运行 MCP Files/);
    expect(keyshotInstallSummary({ copied: 0, retainedFiles: 'original', localScript: true })).toContain('已保留原版 MCP Files.py');
    expect(keyshotInstallSummary({ copied: 0, retainedFiles: 'custom', localScript: true })).toContain('未覆盖');
    expect(keyshotInstallSummary({ copied: 2 })).not.toContain('MCP Files');
    expect(keyshotProbeSummary({ ok: true, application: false }, true)).toContain('MCP Files');
    expect(keyshotProbeSummary({ ok: true, application: false })).not.toContain('MCP Files');
  });

  it('clearly distinguishes first installation from a retained legacy script', () => {
    expect(keyshotInstallSummary({ copied: 2 })).toContain('运行 MCP start。');
    expect(keyshotInstallSummary({ copied: 2 })).not.toContain('Drawer');
    for (const copied of [0, 1, 2]) {
      expect(keyshotInstallSummary({ copied, startScript: 'MCP start - Drawer' })).toMatch(/已保留.*MCP stop.*MCP start - Drawer/);
    }
  });
});
