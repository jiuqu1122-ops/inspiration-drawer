window.__ModuleLoader__.load({
  id: 'drawer-plugin-panel-client',
  factory: require => ({
    inject: ['layout', 'slots', 'locale', 'theme'],
    apply(ctx) {
      if (new URLSearchParams(location.search).get('drawerPlugin') !== '1') return;

      const imagePanel = '[data-dsh-images-panel]';
      const galleryTab = '[data-dsh-images-tab="gallery"]';
      const recipesTab = '[data-dsh-images-tab="recipes"]';
      try { localStorage.setItem('dsh-images:tab', 'recipes'); }
      catch { /* A restricted webview can still select the tab on mount. */ }

      const style = document.createElement('style');
      style.textContent = [
        '#root :has(> [data-rightbar-col]) { grid-template-columns: 0 minmax(0, 1fr) 0 !important; }',
        '#root :has(> [data-rightbar-col]) > :has([data-sidebar-toggle]),',
        '#root [data-sidebar-mask], #root [data-shell-leading], #root [data-side="sidebar"] { display: none !important; }',
        '#root :has(> [data-rightbar-col]) > :has(> [data-global-panel]) { grid-column: 2; }',
        `${imagePanel} [data-dsh-images-settings-button], ${imagePanel} [role="tablist"]:has(> ${galleryTab}) { display: none !important; }`,
        `${imagePanel}:has(${galleryTab}[aria-selected="true"]) { visibility: hidden; }`,
      ].join('\n');
      document.head.append(style);
      const selectRecipes = () =>
        document.querySelector(`${imagePanel} ${recipesTab}[aria-selected="false"]`)?.click();
      const imageView = new MutationObserver(selectRecipes);
      imageView.observe(document.getElementById('root') ?? document.body,
        { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected'] });
      selectRecipes();

      ctx.inject(['uiWorkspace', 'workspaces'], scope => {
        const workspace = scope.workspaces;
        const ui = scope.uiWorkspace;
        const create = workspace.create;
        const start = ui.startSession;
        const virtualImagesWorkspace = 'drawer-chat-image-recipes';
        const createWorkspace = function (input) {
          return input?.path === virtualImagesWorkspace
            ? Promise.resolve({ workspaceId: virtualImagesWorkspace })
            : create.call(this, input);
        };
        const startChat = async function (_workspaceId, options) {
          const prompt = typeof options?.prompt === 'string' ? options.prompt : '';
          // A plugin may only hand off a draft. Sending is owned by the Drawer composer.
          const response = await fetch('/drawer-plugin-chat-draft', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }),
          });
          if (!response.ok) throw new Error('无法打开灵感 Harness 的原生会话。');
        };
        workspace.create = createWorkspace;
        ui.startSession = startChat;
        scope.effect(() => () => {
          if (workspace.create === createWorkspace) workspace.create = create;
          if (ui.startSession === startChat) ui.startSession = start;
        }, 'drawer plugin chat drafts');
      });

      // Adapt existing single-model OBJ panels at their declared file input boundary.
      // Panels that advertise their own STEP implementation keep their native path.
      const modelInputs = new Map();
      const refreshModelInputs = () => {
        for (const [input, state] of modelInputs) {
          if (input.isConnected && !input.multiple && input.accept === state.extended
              && input.closest('[data-drawer-authored-panel]') === state.panel) continue;
          state.dispose();
          modelInputs.delete(input);
        }
        for (const input of document.querySelectorAll('[data-drawer-authored-panel] input[type=file][accept]')) {
          if (input.multiple || modelInputs.has(input)) continue;
          const formats = input.accept.toLowerCase().split(',').map(x => x.trim());
          if (!formats.includes('.obj')) continue;
          const panel = input.closest('[data-drawer-authored-panel]');
          const original = input.accept;
          const additions = ['.stp', '.step', '.3dm'].filter(ext => !formats.includes(ext)
            && !(ext !== '.3dm' && formats.includes('model/step')));
          if (!additions.length) continue;
          const extended = [original, ...additions].join(',');
          input.accept = extended;
          const bar = document.createElement('div');
          bar.style.cssText = 'display:flex;align-items:center;gap:.7em;flex-wrap:wrap;margin:.4em 0;color:var(--drawer-panel-text,inherit)';
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = '直接导入 CAD（' + additions.join(' / ') + '）';
          button.title = '本机读取曲面与网格，并按毫米传给此面板';
          button.dataset.drawerAction = 'secondary';
          button.onclick = () => input.click();
          const status = document.createElement('span');
          status.setAttribute('role', 'status');
          bar.append(button, status);
          panel.prepend(bar);
          const state = { panel, status, additions, extended, worker: null, dispose() {
            state.worker?.terminate();
            state.worker = null;
            if (input.accept === extended) input.accept = original;
            bar.remove();
          } };
          modelInputs.set(input, state);
        }
      };
      const modelView = new MutationObserver(refreshModelInputs);
      modelView.observe(document.getElementById('root') ?? document.body,
        { subtree: true, childList: true, attributes: true, attributeFilter: ['accept', 'type', 'multiple'] });
      refreshModelInputs();
      const readModel = event => {
        const input = event.target;
        const state = modelInputs.get(input);
        if (!state) return;
        const file = input.files?.[0];
        const extension = file?.name.match(/\.[^.]+$/)?.[0].toLowerCase();
        const needsMesh = state.additions.includes(extension);
        const format = extension === '.3dm' ? '3DM' : 'STEP';
        if (event.type === 'input') {
          if (needsMesh) event.stopImmediatePropagation();
          return;
        }
        state.worker?.terminate();
        state.worker = null;
        if (!needsMesh) { state.status.textContent = ''; return; }
        event.stopImmediatePropagation();
        input.value = '';
        if (file.size > 64 * 1024 * 1024) {
          state.status.textContent = format + ' 超过 64 MiB，请单独导出所需零件。';
          return;
        }
        state.status.textContent = '正在本机读取 ' + file.name + '…';
        let worker;
        try { worker = new Worker('/drawer-cad/cad-worker.js'); }
        catch { state.status.textContent = '本机 CAD 读取器未能启动，请检查安装文件。'; return; }
        state.worker = worker;
        const finish = error => {
          worker.terminate();
          state.worker = null;
          if (error) state.status.textContent = format + ' 导入失败。' + error;
        };
        worker.onerror = () => {
          if (state.worker === worker) finish('本机读取器未能完成解析，请检查安装文件或尝试导出较小的零件。');
        };
        worker.onmessage = ({ data }) => {
          if (state.worker !== worker || !input.isConnected) return;
          finish(data.error);
          if (data.error) return;
          try {
            const transfer = new DataTransfer();
            transfer.items.add(new File([data.mesh], file.name + '.obj', { type: 'text/plain' }));
            input.files = transfer.files;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            state.status.textContent = file.name + ' · ' + data.faces.toLocaleString() + ' 个三角面 · 单位 mm';
          } catch {
            state.status.textContent = format + ' 已解析，当前面板未能接收转换后的网格。';
          }
        };
        worker.postMessage(file);
      };
      window.addEventListener('input', readModel, true);
      window.addEventListener('change', readModel, true);

      const paletteTokens = {
        background: '--dsw-alias-bg-base',
        surface: '--dsw-alias-bg-layer-1',
        text: '--dsw-alias-label-primary',
        muted: '--dsw-alias-label-secondary',
        border: '--dsw-alias-border-l1',
        accent: '--dsw-alias-brand-primary',
        onAccent: '--dsw-alias-label-primary-inverted',
      };
      const colorCanvas = document.createElement('canvas');
      colorCanvas.width = colorCanvas.height = 1;
      const pixel = colorCanvas.getContext('2d', { willReadFrequently: true });
      const toHex = (value, background) => {
        if (!pixel || typeof value !== 'string' || value.length > 200 || !CSS.supports('color', value)) return undefined;
        pixel.clearRect(0, 0, 1, 1);
        if (background) {
          pixel.fillStyle = background;
          pixel.fillRect(0, 0, 1, 1);
        }
        const color = value.trim();
        pixel.fillStyle = '#000000';
        pixel.fillStyle = color;
        const fromBlack = pixel.fillStyle;
        pixel.fillStyle = '#ffffff';
        pixel.fillStyle = color;
        if (fromBlack !== pixel.fillStyle) return undefined;
        pixel.fillRect(0, 0, 1, 1);
        const [r, g, b, alpha] = pixel.getImageData(0, 0, 1, 1).data;
        if (alpha === 255) return '#' + [r, g, b].map(channel => channel.toString(16).padStart(2, '0')).join('');
      };
      const pluginThemes = () => ctx.theme.getTheme().themes
        .filter(({ id }) => /^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(id)
          && !['light', 'dark', 'system'].includes(id) && !id.startsWith('drawer-workbench-'))
        .slice(0, 48).flatMap(({ id, colorScheme, tokens }) => {
          const resolve = (token, depth = 0) => {
            const value = tokens?.[token];
            if (typeof value !== 'string' || depth > 6) return undefined;
            const alias = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(value);
            return alias ? resolve(alias[1], depth + 1) : value;
          };
          const background = toHex(resolve(paletteTokens.background), colorScheme === 'dark' ? '#161616' : '#f6f6f6');
          if (!background) return [];
          const colors = { background };
          for (const [key, token] of Object.entries(paletteTokens)) {
            if (key === 'background') continue;
            const color = toHex(resolve(token), key === 'onAccent' ? colors.accent : background);
            if (color) colors[key] = color;
          }
          return [{ id, colorScheme, colors }];
        });
      let themes = pluginThemes();

      // The stock alpha.4 settings shell owns this factory. Mount its exact
      // section contract without also starting onboarding or global settings.
      if (!ctx.slots.spec('settings.section')) {
        ctx.slots.registerFactory({
          name: 'settings.section.view', scope: 'root',
          children: { 'settings.section': { kind: 'list', scope: 'root' } },
        }, ({ id, close, renderSlot }) => renderSlot('settings.section', { close }, { only: id }));
      }
      const { createElement } = require('react');

      let entries = [];
      const settingsPanels = new Map();
      let active = true;
      let pending = false;
      let lastReport = '';
      let publishing;
      const publish = () => {
        if (!active || pending) return;
        pending = true;
        queueMicrotask(async () => {
          const controller = new AbortController();
          publishing = controller;
          const deadline = setTimeout(() => controller.abort(), 4_000);
          try {
            if (!active) return;
            const mainKeys = new Set(ctx.slots.entries('main').map(entry => entry.options.key));
            const item = (entry, id, settings = false) => {
              const { label, order } = entry.options;
              let title;
              try { title = typeof label === 'function' ? label() : label; }
              catch { /* A plugin can register before its translations become available. */ }
              const name = typeof title === 'string' && title.trim() ? title.trim() : entry.options.id;
              return { id, title: (settings ? name + ' · 设置' : name).slice(0, 120),
                module: entry.module, order: Number.isFinite(order) ? order : 0 };
            };
            entries = ctx.slots.entries('sidebar.panellist').flatMap(entry => {
              const { id } = entry.options;
              if (!mainKeys.has(id) || !/^[\w@./:-]{1,128}$/u.test(id)) return [];
              return [item(entry, id)];
            }).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
              .concat(Array.from(settingsPanels, ([id, panel]) => item(panel.entry, id, true)))
              .slice(0, 64).map(({ id, title, module }) => ({ id, title, module }));
            const report = JSON.stringify({ entries, themes, selected: ctx.layout.panelInfo.getSnapshot().activePanelId });
            if (report !== lastReport) {
              const response = await fetch('/drawer-plugin-catalog', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: report,
                signal: controller.signal,
              });
              if (response.ok) lastReport = report;
            }
          } catch { /* The next report retries when the host becomes available. */ }
          finally {
            clearTimeout(deadline);
            if (publishing === controller) publishing = undefined;
            pending = false;
          }
        });
      };
      const select = event => {
        if (entries.some(entry => entry.id === event.detail)) ctx.layout.selectPanel(event.detail);
      };
      // The layout accepts only live, keyed main entries. Let DSH handle
      // injection, locale, error boundaries and disposal inside the Factory.
      ctx.slots.inject('main', () => {
        const sync = () => {
          const sections = new Map();
          for (const entry of ctx.slots.entriesOfSlot('settings.section')) {
            const section = entry.options.id;
            if (typeof section === 'string' && /^[\w@./:-]{1,115}$/u.test(section)) {
              sections.set('dsh-settings:' + section, entry);
            }
          }
          for (const [key, panel] of settingsPanels) {
            if (sections.get(key) === panel.entry) continue;
            if (!sections.has(key) && ctx.layout.panelInfo.getSnapshot().activePanelId === key) {
              ctx.layout.selectPanel(null);
            }
            settingsPanels.delete(key);
            panel.dispose();
          }
          const mainKeys = new Set(ctx.slots.entries('main').map(entry => entry.options.key));
          for (const [key, entry] of sections) {
            if (mainKeys.has(key)) continue;
            const id = entry.options.id;
            const close = () => {
              if (ctx.layout.panelInfo.getSnapshot().activePanelId === key) ctx.layout.selectPanel(null);
            };
            const dispose = ctx.slots.register({ name: 'main', key }, ({ renderFactorySlot }) =>
              createElement('section', {
                style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '24px', overflowWrap: 'anywhere' },
              }, renderFactorySlot('settings.section.view', { id, close })));
            settingsPanels.set(key, { entry, dispose });
          }
          publish();
        };
        sync();
        const unsubscribe = ctx.slots.subscribe('settings.section', sync);
        return () => {
          unsubscribe();
          for (const panel of settingsPanels.values()) panel.dispose();
          settingsPanels.clear();
        };
      });
      // Use the native palettes under client-local names. Setting the built-in
      // preferences directly would write to the separate Harness profile.
      const themeIds = new Map();
      const releasePalettes = ctx.theme.getTheme().themes
        .filter(theme => theme.id === 'light' || theme.id === 'dark')
        .map(theme => {
          const id = 'drawer-workbench-' + theme.id;
          themeIds.set(theme.id, id);
          return ctx.theme.register({ ...theme, id });
        });
      let appearance;
      const applyTheme = () => {
        if (!active || !appearance) return;
        const snapshot = ctx.theme.getTheme();
        const preferredTheme = themes.some(theme => theme.id === appearance.themeId)
          ? appearance.themeId : themeIds.get(appearance.mode);
        if (preferredTheme && snapshot.preference !== preferredTheme) ctx.theme.setTheme(preferredTheme);
      };
      const syncTheme = event => {
        if (!themeIds.has(event.detail?.mode)) return;
        appearance = event.detail;
        applyTheme();
      };
      window.addEventListener('drawer-plugin-select', select);
      window.addEventListener('drawer-plugin-theme', syncTheme);
      ctx.effect(() => {
        const off = [
          ctx.slots.subscribe('main', publish),
          ctx.slots.subscribe('sidebar.panellist', publish),
          ctx.locale.subscribe(publish),
          ctx.layout.panelInfo.subscribe(publish),
          ctx.on('theme/change', () => queueMicrotask(() => {
            if (!active) return;
            themes = pluginThemes();
            publish();
            applyTheme();
          })),
        ];
        // Also retry a report if an earlier request overlapped a slot update.
        const timer = setInterval(publish, 750);
      themes = pluginThemes();
        publish();
        return () => {
          active = false;
          publishing?.abort();
          clearInterval(timer);
          off.forEach(unsubscribe => unsubscribe());
          window.removeEventListener('drawer-plugin-select', select);
          window.removeEventListener('drawer-plugin-theme', syncTheme);
          imageView.disconnect();
          modelView.disconnect();
          window.removeEventListener('input', readModel, true);
          window.removeEventListener('change', readModel, true);
          for (const state of modelInputs.values()) state.dispose();
          releasePalettes.forEach(release => release());
          style.remove();
        };
      }, 'drawer plugin catalog');
    },
  }),
});
