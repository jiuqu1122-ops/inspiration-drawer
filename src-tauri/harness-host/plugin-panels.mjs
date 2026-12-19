import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

const require = createRequire(import.meta.url);
const frontend = '@deepseek-ai/dsh-web-frontend';
const clientPackages = [
  'client-modules', 'client-connection', 'client-hmr', 'typert-registry',
  'api-gateway', 'api-remote-access', 'api-remotes', 'api-session-controller', 'api-settings-controller', 'api-workspace-controller',
  'client-file-upload', 'client-locale', 'client-shortcuts',
  'client-ui-commands', 'client-ui-context-menu', 'client-ui-conversation', 'client-ui-input-trigger',
  // Alpha.4's web shell only supplies cordis, zod and client-store. These active
  // rows provide React/React DOM and the slots/primitives used by the UI graph.
  'client-ui-react', 'client-ui-slots', 'client-ui-primitives',
  'client-ui-layout', 'client-ui-renderer', 'client-ui-responsive', 'client-ui-session',
  'client-ui-session-status', 'client-ui-settings', 'client-ui-sidebar', 'client-ui-theme', 'client-ui-workspace',
];
// Only bundled, fixed assets are reachable on the authenticated plugin origin.
const cadAssets = new Map([
  ['/drawer-cad/cad-worker.js', ['./plugin-panel-client/cad-worker.js', 'text/javascript']],
  ['/drawer-cad/rhino-mesh.js', ['./plugin-panel-client/rhino-mesh.js', 'text/javascript']],
  ['/drawer-cad/rhino3dm.js', ['./node_modules/rhino3dm/rhino3dm.min.js', 'text/javascript']],
  ['/drawer-cad/rhino3dm.wasm', ['./node_modules/rhino3dm/rhino3dm.wasm', 'application/wasm']],
  ['/drawer-cad/earcut.js', ['./node_modules/earcut/dist/earcut.min.js', 'text/javascript']],
  ['/drawer-cad/occt-import-js.js', ['./node_modules/occt-import-js/dist/occt-import-js.js', 'text/javascript']],
  ['/drawer-cad/occt-import-js.wasm', ['./node_modules/occt-import-js/dist/occt-import-js.wasm', 'application/wasm']],
]);
const launchPath = '/drawer-plugin-launch';
const catalogPath = '/drawer-plugin-catalog';
const draftPath = '/drawer-plugin-chat-draft';
const virtualImagesWorkspace = 'drawer-chat-image-recipes';
// The settings card uses POST, but the connector's handlers in 1.0.0
// would also mutate its profile on navigation or a subresource GET.
const figmaWritePaths = new Set(['/api/figma/login/start', '/api/figma/refresh', '/api/figma/disconnect']);
const ticketLifetime = 60_000;
const randomToken = () => randomBytes(32).toString('base64url');
const clientRows = clientPackages.map(name => ({ id: 'drawer-plugin-' + name, name: '@deepseek-ai/dsh-' + name }));
const adapter = { id: 'drawer-plugin-panel-client', name: new URL('./plugin-panel-client/index.mjs', import.meta.url).href };
export const pluginWebServer = {
  id: 'drawer-plugin-web', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 },
};
export const pluginPanelEntryIds = ['drawer-plugin-static', adapter.id, ...clientRows.map(row => row.id)];

async function readPanelBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65_536) throw new Error('Plugin request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readCatalog(request) {
  const { entries, selected, themes } = await readPanelBody(request);
  if (!Array.isArray(entries) || entries.length > 64) throw new Error('Invalid catalog');
  const clean = entries.map(({ id, title, module }) => {
    if (typeof id !== 'string' || !/^[\w@./:-]{1,128}$/u.test(id)
        || typeof title !== 'string' || !title.trim() || title.length > 120) throw new Error('Invalid catalog');
    // Slot registrations report the module that owns the panel, independent of its ID.
    const owner = typeof module === 'string' && /^[\w@./:-]{1,200}$/u.test(module) ? module : undefined;
    return owner ? { id, title, module: owner } : { id, title };
  });
  const themeIds = new Set();
  const cleanThemes = Array.isArray(themes) ? themes.slice(0, 48).flatMap(theme => {
    const { id, colorScheme, colors } = theme ?? {};
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(id) || themeIds.has(id)
        || !['light', 'dark'].includes(colorScheme) || !colors || !/^#[0-9a-f]{6}$/i.test(colors.background)) return [];
    themeIds.add(id);
    const palette = Object.fromEntries(['background', 'surface', 'text', 'muted', 'border', 'accent', 'onAccent']
      .filter(key => typeof colors[key] === 'string' && /^#[0-9a-f]{6}$/i.test(colors[key]))
      .map(key => [key, colors[key]]));
    return [{ id, colorScheme, colors: palette }];
  }) : [];
  return { entries: clean, themes: cleanThemes, selected: clean.some(entry => entry.id === selected) ? selected : null };
}

function cookieValue(header, name) {
  const prefix = name + '=';
  return String(header ?? '').split(';').map(value => value.trim())
    .find(value => value.startsWith(prefix))?.slice(prefix.length);
}

export function createPluginPanels(overlay) {
  const tickets = new Map();
  const session = randomToken();
  const cookieName = 'drawer-plugin-' + randomBytes(8).toString('hex');
  let origin;
  let starting;
  let peer;
  let catalog = null;
  let draft = null;
  const authenticated = headers => cookieValue(headers.get?.('cookie') ?? headers.cookie, cookieName) === session;

  function register(ctx) {
    ctx.on('webserver/request', async (request, response, next) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      if (!origin || request.headers.host !== new URL(origin).host) {
        response.writeHead(403).end();
        return;
      }
      const url = new URL(request.url || '/', origin);
      if (url.pathname === launchPath && request.method === 'GET') {
        const ticket = url.searchParams.get('ticket');
        const launch = tickets.get(ticket);
        tickets.delete(ticket);
        if (!launch || launch.expiresAt < Date.now()) {
          response.writeHead(401).end();
          return;
        }
        response.writeHead(303, {
          'Set-Cookie': `${cookieName}=${session}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          Location: '/?drawerPlugin=1',
        }).end();
        return;
      }
      if (!authenticated(request.headers)) {
        response.writeHead(401).end();
        return;
      }
      if (figmaWritePaths.has(url.pathname) || (url.pathname === '/api/figma/config' && request.method !== 'GET')) {
        if (request.method !== 'POST' || request.headers.origin !== origin) {
          response.writeHead(403).end();
          return;
        }
      }
      const cadAsset = cadAssets.get(url.pathname);
      if (cadAsset && request.method === 'GET') {
        try {
          const body = await readFile(join(dirname(fileURLToPath(import.meta.url)), cadAsset[0]));
          response.writeHead(200, { 'Content-Type': cadAsset[1] }).end(body);
        } catch {
          response.writeHead(503).end('STEP reader unavailable');
        }
        return;
      }
      if (['/__dsh_images/settings', '/__dsh_images/models', '/__dsh_images/catalog'].includes(url.pathname)) {
        response.writeHead(404).end();
        return;
      }
      if (url.pathname === '/__dsh_images/list' && request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[],"hasMore":false,"total":0}');
        return;
      }
      if (url.pathname === '/__dsh_images/workspace' || url.pathname === draftPath) {
        if (request.method !== 'POST' || request.headers.origin !== origin) {
          response.writeHead(403).end();
          return;
        }
        try {
          const body = await readPanelBody(request);
          if (url.pathname === draftPath) {
            if (typeof body?.prompt !== 'string' || body.prompt.length > 12_000) {
              response.writeHead(400).end();
              return;
            }
            draft = { id: randomToken(), prompt: body.prompt };
            response.writeHead(204).end();
          } else {
            response.writeHead(200, { 'Content-Type': 'application/json' })
              .end(JSON.stringify({ ok: true, path: virtualImagesWorkspace, workspaceId: virtualImagesWorkspace }));
          }
        } catch {
          response.writeHead(400).end();
        }
        return;
      }
      if (url.pathname === catalogPath) {
        if (request.method !== 'POST' || request.headers.origin !== origin) {
          response.writeHead(403).end();
          return;
        }
        try {
          catalog = await readCatalog(request);
          response.writeHead(204).end();
        } catch {
          response.writeHead(400).end();
        }
        return;
      }
      await next();
    });
    ctx.on('webserver/upgrade', (request, socket, _head, _peer, next) => {
      if (!origin || request.headers.host !== new URL(origin).host || !authenticated(request.headers)) {
        socket.destroy();
        return;
      }
      return next();
    });
    ctx.on('webserver/authorize', (request, policy) => {
      if (!authenticated(request.headers)) return { kind: 'deny', status: 401 };
      const browserOrigin = request.headers.origin;
      if (browserOrigin && browserOrigin !== origin) return { kind: 'deny', status: 403 };
      if (policy === 'anonymous') return { kind: 'allow' };
      return peer && !peer.signal.aborted ? { kind: 'allow', peer } : { kind: 'deny', status: 503 };
    });
    ctx.inject(['connection', 'remoteAccess'], scope => {
      const kind = 'drawer-plugin-panels';
      scope.remoteAccess.registerPolicy(kind, { bindings: () => [{
        resource: { kind: 'global' },
        role: { name: kind, resource: 'global', actions: ['pluginEvents/follow', 'settings/describe'] },
      }] });
      // Non-owner Clients receive layout events without answering agent waterfalls.
      peer = scope.connection.createPeer({ principal: { kind } });
    });
  }

  async function start(ctx) {
    let distIndex;
    try {
      distIndex = join(dirname(require.resolve(frontend + '/package.json')), 'dist', 'index.html');
    } catch {
      throw new Error('当前测试包缺少插件界面组件。');
    }
    const rows = [
      { id: 'drawer-plugin-static', name: '@deepseek-ai/dsh-host-frontend-static', config: { distIndex } },
      ...clientRows,
      adapter,
    ];
    await ctx.hmr.runExclusive(async () => {
      try {
        await writeFileAtomic(overlay, JSON.stringify([{ insert: rows }]), { mode: 0o600 });
        await ctx.hmr.reconcileProfile();
        if (!ctx.get('webServer') || !ctx.webServer.port || !ctx.get('connection') || !ctx.get('remoteAccess')) {
          throw new Error('插件界面服务未能启动。');
        }
        origin = ctx.webServer.getOrigin();
      } catch (error) {
        await writeFileAtomic(overlay, '[]', { mode: 0o600 });
        await ctx.hmr.reconcileProfile();
        throw error;
      }
    });
  }

  return {
    register,
    catalog: () => catalog && (draft ? { ...catalog, draft } : catalog),
    acknowledgeDraft(id) {
      if (draft && draft.id === id) draft = null;
    },
    async open(ctx) {
      if (!origin) {
        starting ??= start(ctx).finally(() => { starting = undefined; });
        await starting;
      }
      const now = Date.now();
      for (const [ticket, launch] of tickets) if (launch.expiresAt < now) tickets.delete(ticket);
      if (tickets.size >= 8) tickets.delete(tickets.keys().next().value);
      const ticket = randomToken();
      catalog = null;
      tickets.set(ticket, { expiresAt: now + ticketLifetime });
      return { url: origin + launchPath + '?ticket=' + ticket };
    },
  };
}
