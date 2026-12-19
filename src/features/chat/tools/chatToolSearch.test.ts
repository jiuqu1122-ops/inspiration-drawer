import { describe, expect, it } from 'vitest';
import { searchChatTools, searchToolsDefinition } from './chatToolSearch';

const tool = (name: string, description = '') => ({
  type: 'function' as const, function: { name, description, parameters: { type: 'object' } },
});
const many = Array.from({ length: 35 }, (_, i) => tool('mcp__fixture__read_image_chat_attachment_' + i));

describe('scoped tool discovery', () => {
  it('finds only offered Rhino modeling tools by Chinese and English keywords', () => {
    const python = tool('rhino_native_run_python');
    const catalog = [tool('inspect_cad'), tool('rhino_native_get_context'), python];
    for (const query of ['犀牛建模', '犀牛9', 'Rhino8', 'Rhino MCP', 'RhinoCommon']) {
      const rows = searchChatTools(catalog, { query }).tools;
      expect(rows).toContainEqual({ name: python.function.name, description: '执行 Rhino Python 脚本' });
      expect(rows.map(row => row.name)).not.toContain('rhino_native_run_csharp');
    }
  });

  it('ranks whole identifiers in query order ahead of overlapping keywords', () => {
    const catalog = [...many, tool('read'), tool('read_chat_attachment'), tool('read_image')];
    const result = searchChatTools(catalog, { query: 'fixture 先看图 READ_IMAGE、read_chat_attachment，read_image' });
    expect(result.tools.slice(0, 2).map(t => t.name)).toEqual(['read_image', 'read_chat_attachment']);
    expect(result.tools).toHaveLength(6);
    expect(result.nextOffset).toBe(6);
  });

  it('does not activate unrelated fuzzy matches for an exact identifier, but still pages through them', () => {
    const catalog = [tool('read'), tool('read_image'), tool('read_chat_attachment')];
    const result = searchChatTools(catalog, { query: 'read' });
    expect(result.tools.map(t => t.name)).toEqual(['read']);
    expect(result.nextOffset).toBe(1);
    expect(searchChatTools(catalog, { query: 'read', offset: result.nextOffset }).tools).toHaveLength(2);
  });

  it('finds scoped names up to the native 128-character limit, with dots and colons', () => {
    const name = 'mcp__project.v2:read_'.padEnd(128, 'x');
    const catalog = [tool(name), tool(name + 'x'), tool('invalid/name')];
    for (const query of [name, '*']) {
      expect(searchChatTools(catalog, { query }).tools.map(t => t.name)).toEqual([name]);
    }
  });

  it('groups explicit names even beyond the normal page size and deduplicates them', () => {
    const names = many.slice(-9).map(t => t.function.name).reverse();
    const found = searchChatTools([...many, many[34]], { query: names.join(', ') });
    expect(found.tools.map(t => t.name)).toEqual(names);
    expect(found.nextOffset).toBe(names.length);
  });

  it('lists only scoped names on a miss and does not activate suggestions', () => {
    const available = [searchToolsDefinition, tool('read'), tool('read'), tool('bad\nname'), ...many];
    const result = searchChatTools(available, { query: 'unavailableXYZ' });
    expect(result).toMatchObject({ tools: [], total: 0, nextOffset: null, availableTotal: 36 });
    expect(result.availableTools).toEqual(['read', ...many.slice(0, 31).map(t => t.function.name)]);
    expect(searchChatTools([searchToolsDefinition], { query: '*' })).toEqual({ tools: [], total: 0, nextOffset: null });
  });

  it('browses the offered catalog in stable pages without leaking external descriptions', () => {
    const marker = 'untrustedXYZ';
    const external = [tool('mcp__test__example', marker), tool('dsh_plugin__0123456789abcdef_example', marker)];
    const catalog = [...external, ...many];
    expect(searchChatTools(catalog, { query: marker }).tools).toEqual([]);
    const names: string[] = [];
    let offset: number | null = 0;
    do {
      const page = searchChatTools(catalog, { query: '*', offset });
      expect(JSON.stringify(page)).not.toContain(marker);
      expect(page.total).toBe(catalog.length);
      names.push(...page.tools.map(t => t.name));
      offset = page.nextOffset;
    } while (offset !== null);
    expect(names).toEqual(catalog.map(t => t.function.name));
    expect(searchChatTools(many, { query: 'fixture', offset: 33 }).tools.map(t => t.name)).toEqual(names.slice(-2));
  });

  it.each([{ query: ' ' }, { query: '*', offset: -1 }, { query: '*', offset: 0.5 }, { query: '*', name: 'read' }])(
    'rejects malformed searches', input => expect(() => searchChatTools(many, input)).toThrow(),
  );
});
