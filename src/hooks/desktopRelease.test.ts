import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppDialogHost } from '../app/components/AppDialogHost';
import packageSource from '../../package.json?raw';
import npmLock from '../../package-lock.json?raw';
import tauriSource from '../../src-tauri/tauri.conf.json?raw';
import cargoSource from '../../src-tauri/Cargo.toml?raw';
import cargoLock from '../../src-tauri/Cargo.lock?raw';
import workflow from '../../.github/workflows/desktop-release.yml?raw';
import readme from '../../README.md?raw';
import releaseNotes from '../../docs/releases/10.0.0.md?raw';

describe('desktop release', () => {
  it('renders release notes and open-source licenses in Help and About', () => {
    const appVersion = JSON.parse(packageSource).version;
    const html = renderToStaticMarkup(createElement(AppDialogHost, { scope: {
      appVersion, showUpdateLog: true, showAboutSoftware: true,
      textInputDialog: { isOpen: false }, confirmDialog: { isOpen: false },
    } }));
    for (const [, label] of releaseNotes.matchAll(/\*\*(.+?)\*\*/g)) expect(html).toContain(`<strong>${label}</strong>`);
    expect(html).toContain('历史版本');
    expect(html).toContain(`v${appVersion}`);
    expect(html).toContain('更新日志');
    for (const label of ['开源许可与声明', 'Copyright (c) 2026 DeepSeek', 'Copyright (c) 2026 Kada Liao', 'Copyright (c) 2026 philomelcc']) {
      expect(html).toContain(label);
    }
  });
  it('uses one version across the app, native crate and lockfiles without changing identity', () => {
    const pkg = JSON.parse(packageSource); const lock = JSON.parse(npmLock); const tauri = JSON.parse(tauriSource);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/); expect(lock.version).toBe(pkg.version); expect(lock.packages[''].version).toBe(pkg.version);
    expect(tauri.version).toBe(pkg.version); expect(cargoSource.match(/^version = "([^"]+)"/m)?.[1]).toBe(pkg.version);
    expect(cargoLock.replace(/\r\n/g, '\n')).toContain(`name = "inspiration-drawer"\nversion = "${pkg.version}"`);
    expect(tauri.identifier).toBe('com.inspirationdrawer.app'); expect(tauri.productName).toBe('Inspiration Drawer');
    expect(tauri.bundle.createUpdaterArtifacts).toBe(true);
    expect(tauri.plugins.updater.windows.installMode).toBe('passive');
    expect(tauri.bundle.windows.nsis.installMode).toBe('currentUser');
  });
  it('links to the matching build installer and release notes', () => {
    const version = JSON.parse(packageSource).version;
    const build = readme.match(/^当前构建版本 \*\*(\d+\.\d+\.\d+)\*\*\r?$/m)?.[1];
    expect(build).toBe(version);
    expect(readme).toContain(`releases/download/v${version}/Inspiration.Drawer_${version}_x64-setup.exe)`);
    expect(readme).toContain(`releases/tag/v${version})`);
    expect(readme).toContain(`docs/releases/${version}.md)`);
    expect(readme).toContain('downloads/windows/Inspiration-Harness-x64-setup.exe');
    expect(readme.split(/\r?\n/)).toContain(`## ${version} 更新`);
    for (const feature of ['8.0.28 更新', '8.0.29 更新', '8.0.30 更新', '8.0.34 更新', 'Canvas 预览', '.sketch', 'Rhino 8/9', 'GitHub Skills']) expect(readme).toContain(feature);
  });
  it('enables online updates and pins the native toolchain tested for release', () => {
    expect(workflow).toContain("VITE_DISABLE_APP_UPDATES: 'false'");
    expect(workflow).toContain('dtolnay/rust-toolchain@1.98.0');
    expect(workflow).toContain('--latest'); expect(workflow).toContain('TAURI_SIGNING_PRIVATE_KEY');
    for (const feature of ['内置图片和 UI 设计插件', '首页快捷入口', '开源许可与声明']) expect(releaseNotes).toContain(feature);
    expect(JSON.parse(tauriSource).plugins.updater.endpoints).toEqual([
      'https://inspirationdrawer-1475663212.cos.ap-singapore.myqcloud.com/downloads/windows/latest.json',
      'https://github.com/jiuqu1122-ops/inspiration-drawer/releases/latest/download/latest.json',
    ]);
  });
});
