import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { mcpProbeSummary, mcpStateDiagnostic } from './mcpDiagnostics';
import { McpConnectionDetails, WorkbenchMcpSettings } from './WorkbenchMcpSettings';

describe('MCP connection diagnostics', () => {
  it.each(['connected', 'ready'])('distinguishes a %s bundled MCP service from KeyShot application communication', state => {
    const html = renderToStaticMarkup(<McpConnectionDetails builtin state={state} toolCount={33} />);
    expect(html).toContain('MCP 服务可用 · 33 个工具');
    expect(html).toContain('与 KeyShot 应用的通信尚未核实');
    expect(html).toContain('MCP start');
    expect(html).not.toContain('已连接');
  });
  it('retains disabled and failure states and leaves other server labels unchanged', () => {
    const disabled = renderToStaticMarkup(<McpConnectionDetails builtin state="disabled" />);
    expect(disabled).toContain('MCP 服务 · 已停用');
    expect(disabled).not.toContain('服务可用');
    const failed = renderToStaticMarkup(<McpConnectionDetails builtin state="failed" />);
    expect(failed).toContain('MCP 服务 · 连接失败');
    const other = renderToStaticMarkup(<McpConnectionDetails builtin={false} state="ready" toolCount={33}
      entry={{ transport: 'stdio', command: 'C:\\Tools\\custom.exe' }} />);
    expect(other).toContain('本地进程 · custom.exe · 已连接 · 33 个工具');
    expect(other).not.toContain('KeyShot');
  });
  it('retains startup failure stage and real SDK code instead of a generic failed message', () => {
    const text = mcpProbeSummary({ ok: false, stage: 'preflight', code: 'MCP_COMMAND_NOT_FOUND', message: '找不到本地 MCP 启动程序。' });
    expect(text).toContain('启动检查'); expect(text).toContain('MCP_COMMAND_NOT_FOUND'); expect(text).toContain('找不到');
    expect(text).not.toContain('测试通过');
  });
  it('reports listing failures, retry provenance and incomplete cleanup without claiming full success', () => {
    expect(mcpProbeSummary({ ok: false, stage: 'list', message: 'tools/list timed out', attempts: 2 })).toContain('读取工具');
    const text = mcpProbeSummary({ ok: true, toolNames: ['a'], attempts: 2, closeConfirmed: false });
    expect(text).toContain('发现 1 个工具'); expect(text).toContain('配置重载'); expect(text).toContain('尚未确认关闭');
  });
  it('shows actual connection reason and explicitly describes unavailable OAuth UI', () => {
    expect(mcpStateDiagnostic({ name: 'bad', status: { state: 'reconnecting', lastError: 'Connection closed' } })).toBe('Connection closed');
    expect(mcpStateDiagnostic({ name: 'oauth', status: { state: 'waiting-authorization' } })).toContain('尚未接入授权流程');
  });
  it('explains the workspace tool restriction independently from connection success', () => {
    const html = renderToStaticMarkup(<WorkbenchMcpSettings />);
    expect(html).toContain('其他 MCP 工具需要会话完全权限');
    expect(html).toContain('连接成功不会自动扩大权限');
    expect(html).not.toContain('测试失败，请检查服务器地址或配置');
  });
});
