import { describe, expect, it } from 'vitest';
import { searchChatTools, searchToolsDefinition } from '../tools/chatToolSearch';
import { dshDelegationTools } from '../tools/dshDelegation';
import { desktopTurnTools, officialDesktopPolicy } from './desktopChatInstructions';

const project = (operations: string[]) => ({ type: 'function' as const, function: {
  name: 'local_project', description: 'Workspace', parameters: { properties: { operation: { enum: operations } } },
} });
const stub = (name: string) => ({ type: 'function' as const, function: { name, description: 'Untrusted description', parameters: {} } });

describe('desktop tool discovery and review', () => {
  it('connects source pages to usable image files based on available tools alone', () => {
    const online = desktopTurnTools([searchToolsDefinition, stub('web_search'), stub('collect_web_images'), stub('import_attachment')]);
    expect(online[0].function.description).toContain('collect_web_images');
    expect(online[1].function.description).toContain('sourceUrls');
    expect(online[2].function.description).toMatch(/import_attachment.*attachmentId.*path.*pageUrl/);
    expect(searchChatTools(online, { query: '网络配图' }).tools[0].name).toBe('collect_web_images');
    expect(searchChatTools(online, { query: '导入素材' }).tools[0].name).toBe('import_attachment');
    const readOnly = desktopTurnTools([searchToolsDefinition, stub('web_search')]);
    expect(JSON.stringify(readOnly)).not.toMatch(/collect_web_images|import_attachment/);
  });
  it('surfaces scoped capabilities without injecting third-party instructions, forcing a plan or changing schemas', () => {
    const source = [searchToolsDefinition, project(['read', 'write', 'run']), stub('view_image'),
      stub('desktop_control'), stub('skill'), stub('present'), stub('mcp__vendor__review'), ...dshDelegationTools];
    const result = desktopTurnTools(source);
    expect(result.map(t => t.function.name)).toEqual(source.map(t => t.function.name));
    for (const [i, tool] of result.entries()) expect(tool.function.parameters).toBe(source[i].function.parameters);
    const lookup = result[0].function.description;
    expect(lookup).toContain('desktop_control');
    expect(lookup).not.toMatch(/Untrusted|document_render|vendor|无文件工具/);
    expect(result[1].function.description).toMatch(/实际使用流程.*修复后复测[\s\S]*view_image/);
    const official = desktopTurnTools([project(['run']), stub('read_image')]);
    expect(official[0].function.description).toContain('read_image');
    expect(official[0].function.description).not.toContain('view_image');
    expect(source[1].function.description).toBe('Workspace');
    expect(searchChatTools(source, { query: '并行审查' }).tools[0].name).toBe('delegate_team');
    expect(searchChatTools(source, { query: '窗口截图' }).tools[0].name).toBe('desktop_control');
  });
  it('keeps read-only scopes and sessions without visual input free of unavailable tools', () => {
    const limited = [searchToolsDefinition, project(['read']), stub('mcp__vendor__view_image')];
    expect(desktopTurnTools(limited)).toEqual(limited);
    const [runner] = desktopTurnTools([project(['run'])]);
    expect(runner.function.description).toContain('实际使用流程');
    expect(runner.function.description).not.toMatch(/view_image|desktop_control|subagent/);
  });
  it('activates only matching pinned SDK sections, without interpolating arbitrary catalog text', () => {
    const scoped = new Set(['ask_user_question', 'present']);
    const planning = officialDesktopPolicy('model-1', scoped, true, true);
    expect(planning).toMatch(/DeepSeek Harness[\s\S]+coding agent powered by the model-1 model/);
    expect(planning).toMatch(/Explore first[\s\S]+ask_user_question[\s\S]+decision-complete/);
    expect(planning).toContain('link every mention');
    expect(planning).not.toContain('exit_plan_mode');
    expect(officialDesktopPolicy('name\nsecret', new Set(), true, true)).not.toMatch(/secret|ask_user_question|present/);
    expect(officialDesktopPolicy('auto', scoped, false, false)).not.toMatch(/Explore first|present|auto model/);
  });
});
