(() => {
  function imageUnderLink(link, x, y) {
    // Work up from the link to its card. Never search the whole feed or select
    // an image elsewhere on the page when dragging an ordinary link.
    for (let scope = link, depth = 0; scope && depth < 8 && scope !== document.body; scope = scope.parentElement, depth++) {
      const images = scope.querySelectorAll('img');
      if (images.length > 16) break;
      let result;
      let largestArea = 0;
      for (const image of images) {
        if (!image.complete || !image.naturalWidth) continue;
        const rect = image.getBoundingClientRect();
        if (rect.width < 32 || rect.height < 32 || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
        if (getComputedStyle(image).visibility !== 'visible') continue;
        const area = rect.width * rect.height;
        if (area > largestArea) {
          largestArea = area;
          result = image;
        }
      }
      if (result) return result;
    }
  }

  let dragOrigin;
  window.addEventListener('pointerdown', event => {
    dragOrigin = undefined;
    if (!event.isTrusted || event.button !== 0 || !(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (link) dragOrigin = { link, x: event.clientX, y: event.clientY };
  }, true);

  window.addEventListener('dragstart', event => {
    const origin = dragOrigin;
    dragOrigin = undefined;
    const target = event.target;
    if (!event.isTrusted || !event.dataTransfer || !(target instanceof Element) || target instanceof HTMLImageElement) return;
    const link = target.closest('a[href]');
    if (!link) return;
    const point = origin?.link === link ? origin : { x: event.clientX, y: event.clientY };
    const image = imageUnderLink(link, point.x, point.y);
    const url = image?.currentSrc;
    if (!url || !/^https?:\/\//i.test(url)) return;

    // Expose the image that is displayed under the overlay through standard
    // Chromium drag formats, including Windows CF_HTML. No native bridge is used.
    const fragment = document.createElement('img');
    fragment.src = url;
    event.dataTransfer.setData('text/html', fragment.outerHTML);
    event.dataTransfer.setData('text/uri-list', url);
    event.dataTransfer.setData('text/plain', url);
  }, true);
})();
