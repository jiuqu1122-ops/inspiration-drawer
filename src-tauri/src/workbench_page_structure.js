(() => {
  // Read layout from the visible document without collecting page text, form
  // values, URLs, scripts or embedded documents.
  const rows = [];
  const structural = /^(?:header|nav|main|section|article|aside|footer|form|div|ul|ol|li|table|button|input|select|img|svg|canvas|h[1-6]|a)$/;
  const uiRole = /^(?:banner|navigation|main|region|complementary|contentinfo|toolbar|button|tablist|tab|tabpanel|list|listbox|option|menubar|menu|menuitem|dialog|grid|status|separator)$/;
  const walk = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT, {
    acceptNode: node => /^(?:iframe|script|style|template|noscript)$/.test(node.localName)
      ? NodeFilter.FILTER_REJECT : node instanceof SVGElement && node.localName !== 'svg'
        ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT,
  });
  let node = walk.currentNode;
  let scanned = 0;
  for (; node && scanned < 2000 && rows.length < 90; node = walk.nextNode(), scanned++) {
    const role = node.getAttribute('role') || '';
    if (!structural.test(node.localName) && !uiRole.test(role)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || rect.right <= 0 || rect.left >= innerWidth
      || rect.bottom <= 0 || rect.top >= innerHeight) continue;
    const css = getComputedStyle(node);
    if (css.visibility !== 'visible' || css.opacity === '0') continue;
    let depth = 0;
    for (let parent = node.parentElement; parent && depth < 18; parent = parent.parentElement) depth++;
    rows.push({
      tag: node.localName, depth, ...(uiRole.test(role) ? { role } : {}),
      box: [rect.x, rect.y, rect.width, rect.height].map(Math.round),
      display: css.display, position: css.position, gap: css.gap,
      padding: css.padding, radius: css.borderRadius,
      background: css.backgroundColor, color: css.color, fontSize: css.fontSize, fontWeight: css.fontWeight,
      ...(node.matches(':disabled, [aria-disabled="true"]') ? { disabled: true } : {}),
      ...(node.matches('[aria-selected="true"], [aria-pressed="true"]') ? { selected: true } : {}),
      ...(node.matches('[aria-expanded="true"]') ? { expanded: true } : {}),
      ...(css.display.includes('grid') ? { columns: css.gridTemplateColumns.slice(0, 100) } : {}),
      ...(css.display.includes('flex') ? { direction: css.flexDirection, align: css.alignItems, justify: css.justifyContent } : {}),
    });
  }
  return { url: location.href, structure: { kind: 'rendered-page-layout', viewport: [innerWidth, innerHeight],
    boxFields: ['left', 'top', 'width', 'height'], limited: Boolean(node), elements: rows } };
})()
