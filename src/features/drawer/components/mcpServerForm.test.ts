import { describe, expect, it } from 'vitest';
import { editServer, formEntry, newServer } from './mcpServerForm';

describe('MCP server form', () => {
  it('keeps advanced flags, quoted paths, and each argument separate', () => {
    const entry = { transport: 'stdio' as const, command: 'C:/A B/tool.exe', cwd: 'C:/A B', args: ['-m', '你好 世界'],
      env: { HELLO: 'space here' }, enabled: false, timeout: 600 };
    expect(formEntry(editServer('test', { ...entry, command: '"' + entry.command + '"' }))).toEqual(entry);
    expect(formEntry({ ...editServer('test', entry), fields: [] })).not.toHaveProperty('env');
  });
  it('distinguishes Figma desktop and HTTP credentials', () => {
    expect(formEntry(newServer('figma'))).toEqual({ transport: 'streamable-http', url: 'http://127.0.0.1:3845/mcp' });
    const draft = newServer('figma');
    draft.fields = [['Authorization', 'a'], ['authorization', 'b']];
    expect(() => formEntry(draft)).toThrow('重复');
    draft.entry.url = 'https://user:pwd@example.com';
    draft.fields = [];
    expect(() => formEntry(draft)).toThrow('账号密码');
    draft.entry.url = 'file:///tmp/file';
    expect(() => formEntry(draft)).toThrow();
  });
  it('does not try to execute the KeyShot archive', () => {
    const draft = newServer('keyshot');
    draft.entry.command = '安装包.zip';
    expect(() => formEntry(draft)).toThrow('先安装');
  });
});
