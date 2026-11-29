import { MAX_PROTOTYPE_BYTES, prototypeUtf8Length } from './prototypeSchema';

// Preflight, NOT a security boundary or a claim that an arbitrary program
// works. Inspect inert template content; never mount, load or evaluate it in
// the host. Actual observable results are exercised in the sandboxed QA probe.
const embedded = (url: string) => /^(?:data:|#)/i.test(url.trim());
const resourceError = (where: string) => new Error(`交互原型必须是离线单文件：${where} 不能依赖外部资源或本地文件。请内联所需代码和素材。`);
function checkCss(css: string) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/@import\b/i.test(source)) throw resourceError('CSS @import');
  for (const match of source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^()\s]+))\s*\)/gi)) {
    if (!embedded(match[1] ?? match[2] ?? match[3])) throw resourceError('CSS url()');
  }
  return source;
}

// In srcset the comma in a data URL is part of the URL, not a separator.
function checkSrcset(value: string) {
  const candidates = /[^\s,][^\s]*/gy;
  let pos = 0;
  while (pos < value.length) {
    if (/[\s,]/.test(value[pos])) { pos++; continue; }
    candidates.lastIndex = pos;
    const url = candidates.exec(value)![0];
    if (!embedded(url)) throw resourceError('srcset');
    pos = candidates.lastIndex;
    if (!url.endsWith(',')) {
      const next = value.indexOf(',', pos);
      if (next < 0) break;
      pos = next + 1;
    }
  }
}

const eventName = '(?:click|dblclick|input|change|submit|reset|toggle|keydown|keyup|keypress|(?:mouse|pointer|touch|drag)[a-z]+|drop|wheel)';
const eventAttribute = new RegExp('^on' + eventName + '$', 'i');
// Allow delegates, keyboard/pointer UIs and JS-rendered controls. A script
// tag, JSON fixture, animation, or an input by itself is not a wiring signal.
const eventBinding = new RegExp('(?:addEventListener|\\.on)\\s*\\(\\s*[\'"`]' + eventName + '[\'"`]|\\bon' + eventName + '\\s*=(?!=)', 'i');
const executable = (el: Element) => /^(?:|module|(?:text|application)\/(?:java|ecma)script)(?:\s*;.*)?$/i.test((el.getAttribute('type') ?? '').trim());
const inertHandler = /^\s*(?:(?:return\s+(?:false|true)|(?:window\.)?alert\([^;]*\)|(?:event|e)\.preventDefault\(\)|void\s*\(?0\)?)\s*;?\s*)?$/i;

export function assertInteractivePrototypeHtml(value: unknown): void {
  if (typeof value !== 'string' || !/^\s*(?:<!--[^]*?-->\s*)*(?:<!doctype\s+html\b|<html[\s>])/i.test(value)) {
    throw new Error('交互原型需要完整的 HTML 文档，不是 Markdown 围栏、代码片段或文字说明。');
  }
  if (value.length > MAX_PROTOTYPE_BYTES || prototypeUtf8Length(value) > MAX_PROTOTYPE_BYTES) throw new Error('交互原型 HTML 不能超过 2 MB。');
  const template = document.createElement('template');
  template.innerHTML = value;
  const root = template.content;
  let wired = false, css = '';
  const fragments: string[] = [], popovers: string[] = [];
  for (const el of root.querySelectorAll('*')) {
    const tag = el.localName;
    if (['iframe', 'object', 'embed', 'base'].includes(tag)) throw resourceError(`<${tag}>`);
    if (tag === 'script') {
      if (el.hasAttribute('src')) throw resourceError('script[src]');
      if (executable(el) && eventBinding.test(el.textContent ?? '')) wired = true;
    }
    if (tag === 'link' && /(?:^|\s)(?:stylesheet|modulepreload|preload)(?:\s|$)/i.test(el.getAttribute('rel') ?? '')) throw resourceError('link[rel]');
    const attrs = tag === 'image' || tag === 'use' ? ['href', 'xlink:href'] : ['src', 'poster', 'action', 'formaction'];
    for (const attr of attrs) {
      const url = el.getAttribute(attr);
      if (url?.trim() && !embedded(url)) throw resourceError(`${tag}[${attr}]`);
    }
    const srcset = el.getAttribute('srcset');
    if (srcset) checkSrcset(srcset);
    if (tag === 'style') css += checkCss(el.textContent ?? '') + '\n';
    if (el.hasAttribute('style')) checkCss(el.getAttribute('style')!);
    if (el.closest('[hidden],[inert],fieldset[disabled]') || el.matches(':disabled')) continue;
    if ([...el.attributes].some(attr => eventAttribute.test(attr.name) && !inertHandler.test(attr.value))) wired = true;
    if (tag === 'details' && [...el.childNodes].some(child => !(child instanceof Element && child.localName === 'summary') && (child.textContent?.trim() || child.nodeType === 1))) wired = true;
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href?.startsWith('#') && href.length > 1) fragments.push(href.slice(1));
    }
    const target = el.getAttribute('popovertarget');
    if (target && el.matches('button,input[type="button"]')) popovers.push(target);
  }
  if (popovers.some(id => root.getElementById(id)?.hasAttribute('popover'))) wired = true;
  if (/:target\b/i.test(css) && fragments.some(id => root.getElementById(id))) wired = true;
  if (/:checked\b/i.test(css) && root.querySelector('input:is([type="checkbox"],[type="radio"]):not(:disabled)')) wired = true;
  if (!wired) throw new Error('未发现可操作的交互：请把主控件连接到实际的输入/选择、提交或状态切换，并显示与操作对应的结果。只有静态卡片、占位按钮、普通锚点或装饰动画不构成交互流程。');
}
