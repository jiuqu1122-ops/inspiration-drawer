import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';

const testMesh = Buffer.from('v 0 0 0\nv 64 0 0\nv 0 100 0\nv 0 0 43\nf 1 3 2\nf 1 2 4\nf 1 4 3\nf 2 3 4\n');
const scriptText = source => source.replace(/<\/script/gi, '<\\/script');
async function browserExecutable() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) for (const rel of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    const path = join(root, rel);
    if (await access(path).then(() => true, () => false)) return path;
  }
  throw Error('未找到可用于隔离复测的 Edge 或 Chrome。');
}

// Only panel JavaScript runs in the offline, opaque-origin child frame. Never load
// a plugin server entry, a user's browser profile, or the native application bridge.
export async function replayPluginPanel({ source }, { signal }) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 128000) throw Error('缺少可复测的界面源码。');
  signal.throwIfAborted();
  const renderer = await readFile(new URL('../panel-test-react.js', import.meta.url), 'utf8');
  const browser = await chromium.launch({ executablePath: await browserExecutable(), headless: true, chromiumSandbox: true,
    timeout: 15000, args: ['--disable-extensions', '--disable-background-networking'] });
  const abort = () => { void browser.close().catch(() => {}); };
  const deadline = setTimeout(abort, 22000);
  signal.addEventListener('abort', abort, { once: true });
  const steps = [];
  let step = '打开界面', exception;
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false,
      viewport: { width: 1100, height: 760 } });
    const origin = 'https://drawer-replay.invalid/';
    await context.route('**/*', route => route.request().url() === origin && route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>插件隔离复测</title><body></body>' })
      : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(origin);
    page.on('pageerror', error => { exception ??= error; });
    // React can catch and report a render error without rethrowing it to the browser.
    await page.exposeBinding('drawerTestError', ({ frame }, message, stack) => {
      if (frame.parentFrame() === page.mainFrame()) exception ??= { message: String(message), stack: String(stack) };
    });
    const nonce = randomBytes(16).toString('hex');
    const script = text => '<script nonce="' + nonce + '">' + scriptText(text) + '</script>';
    const policy = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
    const html = '<meta http-equiv="Content-Security-Policy" content="' + policy + '"><div id="root"></div>'
      + script("addEventListener('error', e => window.drawerTestError(e.message, e.error?.stack || ''));"
        + "addEventListener('unhandledrejection', e => window.drawerTestError(String(e.reason), e.reason?.stack || ''));")
      + script(renderer)
      + script('window.mountDrawerTestPanel(\n' + source.trim().replace(/;\s*$/, '') + '\n);\n//# sourceURL=drawer-panel-replay.js');
    await page.evaluate(srcdoc => { const f = document.createElement('iframe'); f.sandbox='allow-scripts'; f.width='1040'; f.height='700'; f.srcdoc=srcdoc; document.body.append(f); }, html);
    const view = page.frameLocator('iframe');
    const root = view.locator('#root');
    const settle = async () => {
      await page.waitForTimeout(100);
      if (exception) throw exception;
      if (!await root.locator(':scope > *').count()) throw Error('插件挂载后没有可见界面元素。');
    };
    await root.waitFor({ state: 'attached' }); await settle(); steps.push(step);
    const importer = root.locator('input[type=file]').first();
    if (await importer.count() && /(?:^|,)\s*\.obj\s*(?:,|$)/i.test(await importer.getAttribute('accept') || '')) {
      step = '导入四面体 OBJ 测试模型';
      await importer.setInputFiles({ name: 'drawer-replay.obj', mimeType: 'text/plain', buffer: testMesh }); await settle(); steps.push(step);
    }
    const slider = root.locator('input[type=range]:enabled').first();
    if (await slider.count() && await slider.isVisible()) {
      step = '调整滑块'; await slider.press('ArrowRight'); await settle(); steps.push(step);
    }
    const canvas = root.locator('canvas:visible').first();
    if (await canvas.count()) {
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      if (box && box.width > 5 && box.height > 5) {
        step = '拖动视图并松开指针';
        const x = box.x+Math.min(70,box.width/2), y=box.y+Math.min(65,box.height/2);
        await page.mouse.move(x,y); await page.mouse.down();
        await page.mouse.move(x+4,y+3);
        // Queue multiple real handler updates in one task, then release before React
        // flushes. This exercises deferred state updaters on fast drag/release.
        await canvas.evaluate(el => {
          for (let i=1;i<=12;i++) el.dispatchEvent(new PointerEvent('pointermove', { bubbles:true,
            pointerId:1, buttons:1, clientX:100+2*i, clientY:100+i }));
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles:true, pointerId:1, buttons:0 }));
        });
        await page.mouse.up(); await settle(); steps.push(step);
      }
    }
    return { passed: true, steps };
  } catch (error) {
    signal.throwIfAborted();
    const issue = exception ?? error;
    const match = /drawer-panel-replay\.js:(\d+):(\d+)/.exec(issue.stack || '');
    const line = match ? Math.max(1,Number(match[1])-1) : undefined;
    const excerpt = line && source.split('\n').slice(Math.max(0,line-8),line+6).join('\n').slice(0,2400);
    return { passed: false, steps, failedStep: step, message: String(issue.message || issue).slice(0,450), line, excerpt };
  } finally {
    clearTimeout(deadline); signal.removeEventListener('abort', abort); await browser.close().catch(() => {});
  }
}
