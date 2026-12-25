import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'vite';

// Run with Edge and playwright-core (or point DRAWER_HARNESS_RUNTIME at h/).
// The only native boundary is mocked. No session, network, or local image is needed.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://reply-image.test';
const conversationId = 'conversation-123';
const file = 'D:\\项目 A\\效果图 (深色) #2 & 中文.png';
const encoded = 'C:/导出/完成度 80% [版本] + 选择.png';
const preview = (messageId, path) => ['chat_preview_reply_image', { conversationId, messageId, path }];

async function assets() {
  const entry = join(repo, '__reply_image_ui__.js').replaceAll('\\', '/');
  const bundle = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'reply-image-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) {
        if (id !== entry) return;
        return [
          "import { createElement as h, useState, useCallback } from 'react';",
          "import { createRoot } from 'react-dom/client';",
          "import { ChatMessage } from '/src/features/chat/components/ChatMessage.tsx';",
          "import { ChatImageGallery } from '/src/features/chat/components/ChatImageGallery.tsx';",
          "import { ChatHtmlPreview } from '/src/features/chat/components/ChatHtmlPreview.tsx';",
          "import { getMessageHtmlArtifacts } from '/src/features/chat/html/chatHtmlArtifacts.ts';",
          "import { ChatMarkdown } from '/src/features/chat/components/ChatMarkdown.tsx';",
          "import '/src/features/chat/components/chat.css';",
          "const root = createRoot(document.getElementById('root'));",
          'function Fixture({ message }) {',
          '  const [gallery, setGallery] = useState();',
          '  const [html, setHtml] = useState();',
          '  const onPreviewMedia = useCallback((media, related) => setGallery({ selectedId: media.id, images: related }), []);',
          "  if (message.role === 'document') return h(ChatMarkdown, { content: message.content,",
          '    messageId: message.id, conversationId: message.conversationId, localDocument: true });',
          '  return [h(ChatMessage, { key: 1, message, onPreviewMedia, onPreviewHtml: setHtml }),',
          '    html && h(ChatHtmlPreview, { key: 3, docked: true, conversationId: message.conversationId,',
          '      artifacts: getMessageHtmlArtifacts(message), selectedId: html, followLatest: false, onClose: () => setHtml(null) }),',
          '    gallery && h(ChatImageGallery, { key: 2, ...gallery, onClose: () => setGallery(null) })];',
          '}',
          'window.renderMessage = message => root.render(h(Fixture, { message }));',
        ].join('\n');
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  return {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/chat.css"><div id="root"></div><script type="module" src="/chat.js"></script>'],
    '/chat.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/chat.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
}

test('Edge renders local Markdown images only from a completed assistant reply and a native snapshot', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const files = await assets();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const asset = url.origin === origin && files[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(() => {
    globalThis.setSnapshot = ([width, height]) => {
      const canvas = globalThis.document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').fillRect(0, 0, width, height);
      globalThis.snapshot = canvas.toDataURL('image/png');
    };
    globalThis.setSnapshot([320, 160]);
    globalThis.calls = [];
    globalThis.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        globalThis.calls.push([command, args]);
        if (command === 'chat_reveal_reply_path' || command === 'desktop_turn_changes') return;
        if (command === 'chat_preview_reply_html') {
          if (globalThis.denyHtml) throw new Error('文件已更改');
          return '<button onclick="this.textContent=42">Run</button>' + ' '.repeat(710_000);
        }
        if (command !== 'chat_preview_reply_image') throw new Error('Unexpected command');
        if (args.messageId === 'denied') throw new Error('No matching receipt');
        if (args.messageId === 'corrupt') return 'data:image/png;base64,AA==';
        if (args.messageId === 'untrusted') return 'file:///C:/unexpected.png';
        return globalThis.snapshot;
      },
    };
  });
  await page.goto(origin);
  const calls = () => page.evaluate(() => globalThis.calls);
  const render = async (id, content, status = 'completed', role = 'assistant') => {
    await page.evaluate(message => globalThis.renderMessage(message), {
      id, content, role, status, conversationId, createdAt: 1, attachments: [], toolCalls: [],
    });
  };
  const local = page.locator('.chat-reply-image');
  const image = local.locator('img');
  const expected = [];

  await t.test('SVG code and preview switch independently, zoom and copy the original source', async () => {
    const svg = '<svg viewBox="0 0 100 40"><rect width="100" height="40" fill="#2874d2"/></svg>';
    const fence = '~~~svg\n' + svg + '\n~~~';
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { async writeText(text) { globalThis.copied = text; } },
    }));
    await render('svg', fence + '\n\n' + fence);
    const blocks = page.locator('.chat-markdown__code-block');
    const first = blocks.first();
    const preview = first.getByRole('button', { name: '预览', exact: true });
    const code = first.getByRole('button', { name: '代码', exact: true });
    await preview.waitFor();
    assert.equal(await blocks.count(), 2);
    assert.equal(await preview.getAttribute('aria-pressed'), 'true');
    await first.locator('img').evaluate(img => img.decode());
    await first.getByRole('button', { name: '复制代码' }).click();
    assert.equal(await page.evaluate(() => globalThis.copied), svg);
    await code.click();
    await first.locator('pre').waitFor();
    assert.equal((await first.locator('pre').textContent()).trim(), svg);
    assert.equal(await code.getAttribute('aria-pressed'), 'true');
    assert.equal(await blocks.nth(1).locator('img').count(), 1);
    await preview.click();
    await first.getByRole('button', { name: '放大预览 SVG' }).click();
    const dialog = page.getByRole('dialog', { name: 'SVG 矢量图预览' });
    await dialog.locator('img').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await render('broken-svg', '~~~svg\n<svg><path></svg>\n~~~');
    await first.locator('pre').waitFor();
    await first.getByText('SVG 图片加载失败', { exact: false }).waitFor();
    assert.equal(await first.locator('img').count(), 0);
    assert.deepEqual(await calls(), []);
  });

  await t.test('SVG local copies render their pixels, including nested and legacy references', async () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="120" height="80">',
      '<defs><linearGradient id="color"><stop stop-color="#cc3333"/></linearGradient>',
      '<rect id="tile" fill="url(#color)" width="10" height="10"/>',
      '<g id="row">' + Array.from({ length: 12 }, (_, i) => '<use href="#tile" x="' + (10 * i) + '"/>').join('') + '</g></defs>',
      Array.from({ length: 8 }, (_, i) => '<use xlink:href="#row" y="' + (10 * i) + '"/>').join(''),
      '</svg>',
    ].join('\n');
    await render('local-refs', '~~~svg\n' + svg + '\n~~~');
    const block = page.locator('.chat-markdown__code-block').first();
    await block.getByRole('button', { name: '预览', exact: true, pressed: true }).waitFor();
    const pixel = await block.locator('img').evaluate(async img => {
      await img.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(115, 75, 1, 1).data);
    });
    assert.deepEqual(pixel, [204, 51, 51, 255]);
    await block.getByRole('button', { name: '代码', exact: true }).click();
    assert.equal((await block.locator('pre').textContent()).trim(), svg);
    assert.deepEqual(await calls(), []);
  });

  await t.test('SVG previews reject unsafe, cyclic, missing and excessively nested references with a visible reason', async () => {
    const fanout = Array.from({ length: 18 }, (_, i) =>
      '<g id="g' + (i + 1) + '">' + ('<use href="#g' + i + '"/>').repeat(2) + '</g>').join('');
    const blocked = [
      '<use href="https://example.test/asset.svg#tile"/>',
      '<use href="&#104;ttps://example.test/asset.svg#tile"/>',
      '<use href="file:///C:/asset.svg#tile"/>',
      '<use href="data:image/svg+xml,abc"/>',
      '<use href="#missing"/>',
      '<use xml:base="https://example.test/" href="#g0"/>',
      '<use href="#g0" xlink:href="https://example.test/asset.svg#tile"/>',
      '<use href="#g0" onload="throw 1"/>',
      '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>',
      '<defs>' + fanout + '</defs><use href="#g18"/>',
    ];
    const fences = blocked.map(body => '~~~svg\n<svg xmlns:xlink="http://www.w3.org/1999/xlink"><rect id="g0"/>' + body + '</svg>\n~~~');
    await render('unsafe-refs', fences.join('\n\n'));
    const blocks = page.locator('.chat-markdown__code-block');
    await blocks.last().getByRole('status').waitFor();
    assert.equal(await blocks.getByRole('status').count(), blocked.length);
    assert.equal(await blocks.locator('pre').count(), blocked.length);
    assert.equal(await blocks.locator('img').count(), 0);
    assert.deepEqual(await calls(), []);
  });

  await t.test('streaming, failed, user, document, external and invalid paths never invoke the reader', async () => {
    for (const [role, status] of [['assistant', 'error'], ['user', 'completed'], ['document', 'completed'], ['assistant', 'streaming']]) {
      const id = role + status;
      await render(id, '信息-' + id + '\n\n![截图](<' + file + '>)', status, role);
      await page.getByText('信息-' + id, { exact: false }).waitFor();
      assert.equal(await local.count(), 0);
      assert.equal(await page.locator('img').count(), 0);
    }
    await render('external', '[普通链接](https://example.test/page)\n\n![外链](https://example.test/a.png)\n\n' +
      '![共享](file://host/share/img.png) ![越界](C:/../img.png) ![设备](C:/CON.png)');
    await page.getByRole('link', { name: '普通链接' }).waitFor();
    assert.equal(await page.locator('img').count(), 1);
    assert.equal(await page.locator('img').getAttribute('src'), 'https://example.test/a.png');
    assert.equal(await local.count(), 0);
    assert.deepEqual(await calls(), []);
  });

  await t.test('completion loads the scoped PNG, opens the real gallery, zooms and closes', async () => {
    const content = '![运行效果](<' + file + '>)';
    await render('complete', content, 'streaming');
    await page.getByText('运行效果', { exact: true }).waitFor();
    assert.deepEqual(await calls(), []);
    await render('complete', content);
    await image.waitFor();
    const snapshot = await page.evaluate(() => globalThis.snapshot);
    assert.equal(await image.getAttribute('src'), snapshot);
    assert.deepEqual(await image.evaluate(i => [i.naturalWidth, i.naturalHeight]), [320, 160]);
    await local.getByRole('button', { name: '放大查看 · 运行效果' }).click();
    const gallery = page.getByRole('dialog');
    await gallery.getByRole('img', { name: '运行效果' }).waitFor();
    assert.equal(await gallery.locator('img').getAttribute('src'), snapshot);
    await gallery.getByLabel('缩放比例').selectOption('200');
    await page.waitForFunction(() => globalThis.document.querySelector('dialog img')?.getBoundingClientRect().width === 640);
    await gallery.getByRole('button', { name: '关闭预览' }).click();
    await gallery.waitFor({ state: 'hidden' });
    expected.push(preview('complete', file));
    assert.deepEqual(await calls(), expected);
  });

  await t.test('URL-encoded Unicode, percent, brackets and plus survive a file URI', async () => {
    await render('encoded', '![](file:///' + encodeURI(encoded) + ')');
    await local.getByRole('img', { name: encoded.split('/').pop() }).waitFor();
    expected.push(preview('encoded', encoded));
    assert.deepEqual(await calls(), expected);
  });

  await t.test('denied, corrupt and non-data responses fall back to reveal-only links', async () => {
    for (const id of ['denied', 'corrupt', 'untrusted']) {
      await render(id, '![' + id + '](<' + file + '>)');
      const link = local.getByRole('link', { name: id });
      await link.waitFor();
      await local.getByText('预览不可用，可定位原文件').waitFor();
      assert.equal(await image.count(), 0);
      assert.equal(await local.getByRole('button').count(), 0);
      await link.click();
      expected.push(preview(id, file), ['chat_reveal_reply_path', { conversationId, path: file }]);
      assert.deepEqual(await calls(), expected);
    }
  });
  await t.test('local thumbnails fit 240 × 160 and the available message width without stretching', async () => {
    const sizes = [[380, 330], [1680, 720], [360, 1800], [48, 36]];
    for (const [width, height] of sizes) {
      const id = 'thumbnail-' + width + 'x' + height;
      await page.evaluate(size => globalThis.setSnapshot(size), [width, height]);
      await render(id, '![' + id + '](<' + file + '>)');
      const thumbnail = local.getByRole('img', { name: id });
      await thumbnail.waitFor();
      for (const viewport of [1024, 186]) {
        await page.setViewportSize({ width: viewport, height: 720 });
        const bounds = await thumbnail.evaluate(async img => {
          await img.decode();
          const box = img.getBoundingClientRect();
          const message = img.closest('.chat-markdown').getBoundingClientRect();
          const page = img.ownerDocument.documentElement;
          return {
            natural: [img.naturalWidth, img.naturalHeight], width: box.width, height: box.height,
            available: message.width, overflows: box.left < message.left - 1 || box.right > message.right + 1
              || page.scrollWidth > page.clientWidth,
          };
        });
        const label = id + ' in ' + viewport + 'px ' + JSON.stringify(bounds);
        assert.deepEqual(bounds.natural, [width, height], label);
        assert.equal(bounds.overflows, false, label);
        assert.ok(bounds.width <= 240 && bounds.height <= 160, label);
        const scale = Math.min(1, 240 / width, 160 / height, bounds.available / width);
        assert.ok(Math.abs(bounds.width - width * scale) <= 1 && Math.abs(bounds.height - height * scale) <= 1, label);
      }
      expected.push(preview(id, file));
    }
    assert.deepEqual(await calls(), expected);
  });
  await t.test('passes the original admitted turn to reveal a viewed native workspace screenshot', async () => {
    await page.setViewportSize({ width: 1200, height: 840 });
    const path = 'C:/private/dsh-runtime-v2/owner/session/workspace/screen.png';
    const requestId = 'originating-turn';
    await page.evaluate(message => globalThis.renderMessage(message), {
      id: 'screen', content: '![截图](' + path + ')', role: 'assistant', status: 'completed', dshTurnId: requestId,
      conversationId, createdAt: 1, attachments: [], toolCalls: [],
    });
    await local.getByRole('img', { name: '截图' }).waitFor();
    await local.getByRole('link', { name: '截图' }).click();
    expected.push(['desktop_turn_changes', { conversationId, requestId }], preview('screen', path),
      ['chat_reveal_reply_path', { conversationId, requestId, path }]);
    assert.deepEqual(await calls(), expected);
  });
  await t.test('file links in a table and a named folder link only request selection when clicked', async () => {
    const folder = 'E:/Old Project/资料';
    const paths = [folder + '/report.dat', folder + '/report.dat-wal'];
    await render('historical-paths', '[所在目录](<' + folder + '>)\n\n| 文件 |\n| --- |\n' +
      paths.map(path => '| [' + path.split('/').pop() + '](<' + path + '>) |').join('\n'));
    const table = page.getByRole('table');
    await table.waitFor();
    assert.equal(await table.getByRole('link').count(), 2);
    assert.deepEqual(await calls(), expected);
    for (const path of [folder, ...paths]) {
      const name = path === folder ? '所在目录' : path.split('/').pop();
      await page.getByRole('link', { name, exact: true }).click();
      expected.push(['chat_reveal_reply_path', { conversationId, path }]);
      assert.deepEqual(await calls(), expected);
    }
  });
  await t.test('large delivered SVG previews use the verified copy and keep file actions on failure', async () => {
    const path = 'D:/delivery/drawing.svg';
    const show = id => page.evaluate(message => globalThis.renderMessage(message), {
      id, content: '矢量图', role: 'assistant', status: 'completed', conversationId, createdAt: 1, attachments: [],
      toolCalls: [{ id: 'vector', messageId: id, status: 'completed', toolName: 'present', createdAt: 2,
        argumentsJson: '{}', resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present',
          files: [{ path, name: 'drawing.svg', sourcePath: 'C:/project/drawing.svg', bytes: 1_260_000 }] }) }],
    });
    await show('large-svg');
    const thumbnail = page.getByLabel('放大预览 SVG');
    await thumbnail.click();
    const modal = page.getByRole('dialog', { name: 'SVG 矢量图预览' });
    assert.match(await modal.locator('img').getAttribute('src'), /^data:image\/png;base64,/);
    await page.keyboard.press('Escape');
    await page.getByTitle('预览 SVG 矢量图').click();
    await modal.getByLabel('关闭 SVG 预览').click();
    await show('denied');
    await page.getByText('此 SVG 暂时无法预览。').waitFor();
    assert.equal(await thumbnail.count(), 0);
    await page.getByTitle('打开文件', { exact: true }).waitFor();
    for (const messageId of ['large-svg', 'denied']) {
      expected.push(['chat_preview_reply_image', { conversationId, messageId, callId: 'vector', path }]);
    }
    assert.deepEqual(await calls(), expected);
  });

  await t.test('a large delivered HTML opens from either Markdown or its card and stays in a sandbox', async () => {
    await page.setViewportSize({ width: 1200, height: 840 });
    const path = 'D:/delivery/report.html';
    const artifact = { id: 'html', name: 'report.html', path, sourcePath: 'C:/project/report.html', bytes: 710_047 };
    await page.evaluate(message => globalThis.renderMessage(message), {
      id: 'large', content: '![交互页面](C:/project/report.html)', role: 'assistant', status: 'completed',
      conversationId, createdAt: 1, attachments: [], toolCalls: [{
        id: 'present-1', messageId: 'large', status: 'completed', toolName: 'present', createdAt: 2,
        argumentsJson: '{}', resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present', files: [artifact] }),
      }],
    });
    const link = page.getByRole('link', { name: '交互页面' });
    await link.waitFor();
    assert.deepEqual(await calls(), expected);
    const read = ['chat_preview_reply_html', { conversationId, messageId: 'large', callId: 'present-1', path }];
    await link.click();
    const frame = page.frameLocator('iframe[title="HTML 交互预览"]');
    await frame.getByRole('button', { name: 'Run' }).click();
    await frame.getByText('42').waitFor();
    assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    await page.getByLabel('关闭预览').click();
    await page.evaluate(() => { globalThis.denyHtml = true; });
    await page.getByTitle('预览 HTML', { exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '文件已更改' }).waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    await page.evaluate(() => { globalThis.denyHtml = false; });
    await page.getByLabel('刷新预览').click();
    await frame.getByRole('button', { name: 'Run' }).waitFor();
    assert.deepEqual(await calls(), [...expected, read, read, read]);
  });
  assert.deepEqual(errors, []);
});
