import { describe, expect, it } from 'vitest';
import { searchChatTools, searchToolsDefinition } from '../tools/chatToolSearch';
import { dshDelegationTools } from '../tools/dshDelegation';
import { desktopMcpSetupGuidance, desktopTurnTools, officialDesktopPolicy } from './desktopChatInstructions';
import { initialToolNames } from './turnToolLoading';

const project = (operations: string[]) => ({ type: 'function' as const, function: {
  name: 'local_project', description: 'Workspace', parameters: { properties: { operation: { enum: operations } } },
} });
const stub = (name: string) => ({ type: 'function' as const, function: { name, description: 'Untrusted description', parameters: {} } });

describe('desktop tool discovery and review', () => {
  it('describes external working directories only for confirmed full access', () => {
    const catalog = ['read', 'write', 'edit', 'run_command'].map(stub);
    const tools = desktopTurnTools(catalog, false, undefined, true);
    expect(tools[3].function.description).toMatch(/workdir.*其他本地目录的绝对路径/);
    for (const tool of tools.slice(0, 3)) expect(tool.function.description).toContain('工作区外');
    expect(JSON.stringify(desktopTurnTools(catalog, false))).not.toMatch(/其他本地目录|工作区外/);
  });

  it('describes concurrent image options and how to review the correct image only when available', () => {
    const tools = desktopTurnTools(['generate_image', 'generate_image_variants', 'import_attachment',
      'read_chat_attachment', 'read_image'].map(stub), false);
    expect(tools[0].function.description).toMatch(/count.*并发.*generate_image_variants/s);
    expect(tools[3].function.description).toMatch(/图片附件.*import_attachment.*read_image/);
    expect(tools[4].function.description).toContain('media.id');
    expect(JSON.stringify(desktopTurnTools([stub('generate_image')]))).not.toContain('generate_image_variants');
    expect(desktopTurnTools([stub('read_image')])[0].function.description).not.toContain('media.id');
  });

  it('explains how to pass historical references without repeating or expanding the image directory', () => {
    const generation = [stub('generate_image'), stub('generate_image_variants')];
    const index = '[{"attachmentId":"prior-cup"}]';
    const tools = desktopTurnTools([...generation, stub('edit_image'), stub('list_chat_images')], false, index);
    for (const tool of tools.slice(0, 2)) {
      expect(tool.function.description).toMatch(/edit_image.*list_chat_images.*attachmentIds/);
      expect(tool.function.description).not.toContain('prior-cup');
    }
    expect(tools[2].function.description).toContain(index);
    expect(JSON.stringify(desktopTurnTools(generation, false, index))).not.toMatch(/edit_image|list_chat_images|prior-cup/);
  });

  it('uses the MCP server settings for setup and keeps the hint out of ordinary tool use', () => {
    const figma = desktopMcpSetupGuidance('帮我接一下figma 的mcp');
    expect(figma).toMatch(/设置 → MCP 服务器.*测试连接.*添加服务器.*在 Figma 开启桌面 MCP.*Figma 桌面版/);
    expect(figma).toMatch(/不要安装 DSH 插件.*YAML.*active.*只读回执.*不要重复探测/);
    for (const request of ['帮我装一下 KeyShot MCP', '帮我装一下KeyShotMCP', 'configure my MCP server']) {
      expect(desktopMcpSetupGuidance(request)).toContain('设置 → MCP 服务器');
      expect(desktopMcpSetupGuidance(request)).not.toContain('Figma');
    }
    expect(desktopMcpSetupGuidance('使用 Blender MCP 打开场景')).toBe('');
    expect(desktopMcpSetupGuidance('安装 DSH 插件')).toBe('');
    expect(desktopMcpSetupGuidance('不要安装 Figma MCP')).toBe('');
  });

  it('routes explicit Figma DSH setup to the authorized manager only', () => {
    const initial = (text: string, available = ['plugin_manager', 'connect_mcp_server']) => initialToolNames({
      text, prior: { names: new Set() }, attachments: false, office: false, project: false, rhino: false, blender: false, model: false,
    }, new Set(available));
    for (const text of ['帮我安装 dsh-figma-mcp@1.0.0', '帮我装 Figma 的 DSH 插件', 'install the DSH Figma plugin']) {
      expect(desktopMcpSetupGuidance(text)).toMatch(/plugin_manager.*list_bundles.*install_bundle.*DSH 设置.*OAuth.*whoami/);
      expect(initial(text)).toEqual(['plugin_manager']);
      expect(initial(text, ['request_full_permission'])).toEqual(['request_full_permission']);
    }
    for (const text of ['不要安装 dsh-figma-mcp', '假如我让软件安装 dsh-figma-mcp，它能搞定吗', '用 Figma 的 DSH 插件看一下设计稿']) {
      expect(desktopMcpSetupGuidance(text)).toBe('');
      expect(initial(text)).not.toContain('plugin_manager');
    }
    expect(initial('帮我装 Figma MCP')).not.toContain('plugin_manager');
  });

  it('links an imported attachment to scoped authoring and job tools without preloading command schemas', () => {
    const authoring = ['load_workspace_dependencies', 'write', 'run_command', 'present'];
    const catalog = [searchToolsDefinition, project(['run']), stub('import_attachment'), ...authoring.map(stub), stub('job_output')];
    const tools = desktopTurnTools(catalog, false);
    const descriptions = new Map(tools.map(tool => [tool.function.name, tool.function.description]));
    const first = initialToolNames({ text: '转换附件', prior: { names: new Set() }, attachments: true, office: false,
      project: false, rhino: false, blender: false, model: false }, new Set(descriptions.keys()));
    expect(first).toEqual(['search_tools', 'import_attachment']);
    expect(descriptions.get('import_attachment')).toContain('同一工作区使用 ' + authoring.join(' '));
    expect(searchChatTools(catalog, { query: authoring.join(' ') }).tools.map(tool => tool.name)).toEqual(authoring);
    expect(descriptions.get('run_command')).toMatch(/load_workspace_dependencies.*绝对路径.*PATH/);
    expect(descriptions.get('run_command')).toMatch(/jobId.*job_output\(job_id, wait=true\)/);
    expect(descriptions.get('run_command')).toMatch(/run_in_background=true.*提前结束等待/);
    expect(descriptions.get('present')).toMatch(/每批最多 8 项.*只补缺项/s);
    expect(descriptions.get('present')).toContain('仅用 present 交付完整成品');
    expect(desktopTurnTools([stub('read_image')])[0].function.description).toContain('![预览](<读取时的图片路径>)');
    expect(descriptions.get('local_project')).toMatch(/run_command.*工作目录不同.*绝对路径/);
    expect(descriptions.get('local_project')).toMatch(/未选项目且有完全权限.*用户主目录.*同一条命令.*绝对路径/);
    expect(descriptions.get('run_command')).toContain('在命令实际工作目录中生成文件');
    for (const name of ['local_project', 'run_command']) {
      expect(descriptions.get(name)).toMatch(/重试前.*已有文件.*结果未知.*勿重复/);
      expect(descriptions.get(name)).toMatch(/另开终端.*Start-Process -WindowStyle Hidden.*交互窗口时除外/);
    }
  });
  it('points scoped workspace tools at native delivery paths for standalone outputs', () => {
    const producers = [stub('run_command'), stub('write'), stub('edit'), project(['run'])];
    for (const tool of desktopTurnTools([...producers, stub('present')]).slice(0, producers.length)) {
      expect(tool.function.description).toMatch(/独立交付.*present.*回执中的绝对路径/);
    }
    expect(JSON.stringify(desktopTurnTools(producers))).not.toContain('present');
    expect(desktopTurnTools([project(['read']), stub('present')])[0].function.description).toBe('Workspace');
  });

  it('keeps command hints within the current catalog and operation scope', () => {
    const limited = desktopTurnTools([stub('import_attachment'), project(['read']), stub('mcp__vendor__run')], false);
    expect(JSON.stringify(limited)).not.toMatch(/run_command|job_output|load_workspace_dependencies|重试前/);
    const [attachment, command] = desktopTurnTools([stub('import_attachment'), stub('run_command')], false);
    expect(attachment.function.description).toContain('run_command');
    expect(attachment.function.description).not.toMatch(/write|present|load_workspace_dependencies/);
    expect(command.function.description).not.toMatch(/job_output|load_workspace_dependencies/);
  });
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
    for (const tool of [result[2], official[1]]) {
      expect(tool.function.description).toMatch(/当前对话工作区或已授权项目.*之前轮次.*相对路径/);
    }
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
