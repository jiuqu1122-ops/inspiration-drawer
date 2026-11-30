window.__ModuleLoader__.load({
  id: 'drawer-plugin-panel-client',
  factory: () => ({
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
        const startChat = function (workspaceId, options) {
          const prompt = options?.prompt;
          if (typeof prompt !== 'string' || !prompt.trim()) return start.call(this, workspaceId, options);
          // A plugin may only hand off a draft. Sending is owned by the Drawer composer.
          void fetch('/drawer-plugin-chat-draft', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }),
          }).then(response => {
            if (!response.ok) throw new Error('The chat draft could not be delivered.');
          }).catch(() => navigator.clipboard?.writeText(prompt).catch(() => {}));
        };
        workspace.create = createWorkspace;
        ui.startSession = startChat;
        scope.effect(() => () => {
          if (workspace.create === createWorkspace) workspace.create = create;
          if (ui.startSession === startChat) ui.startSession = start;
        }, 'drawer plugin chat drafts');
      });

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

      let entries = [];
      let active = true;
      let pending = false;
      let lastReport = '';
      const publish = () => {
        if (!active || pending) return;
        pending = true;
        queueMicrotask(async () => {
          try {
            if (!active) return;
            const mainKeys = new Set(ctx.slots.entries('main').map(entry => entry.options.key));
            entries = ctx.slots.entries('sidebar.panellist').flatMap(({ options }) => {
              const { id, label, module } = options;
              if (!mainKeys.has(id) || !/^[\w@./:-]{1,128}$/u.test(id)) return [];
              let title;
              try { title = typeof label === 'function' ? label() : label; }
              catch { /* A plugin can register before its translations become available. */ }
              return [{ id, title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : id,
                module, order: Number.isFinite(options.order) ? options.order : 0 }];
            }).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
              .slice(0, 64).map(({ id, title, module }) => ({ id, title, module }));
            const report = JSON.stringify({ entries, themes, selected: ctx.layout.panelInfo.getSnapshot().activePanelId });
            if (report !== lastReport) {
              const response = await fetch('/drawer-plugin-catalog', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: report,
              });
              if (response.ok) lastReport = report;
            }
          } catch { /* The next report retries when the host becomes available. */ }
          finally { pending = false; }
        });
      };
      const select = event => {
        if (entries.some(entry => entry.id === event.detail)) ctx.layout.selectPanel(event.detail);
      };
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
          clearInterval(timer);
          off.forEach(unsubscribe => unsubscribe());
          window.removeEventListener('drawer-plugin-select', select);
          window.removeEventListener('drawer-plugin-theme', syncTheme);
          imageView.disconnect();
          releasePalettes.forEach(release => release());
          style.remove();
        };
      }, 'drawer plugin catalog');
    },
  }),
});
