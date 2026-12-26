/** The viewer's own context menu, used where the page has something to offer, such as an image to copy. */

const ctxMenu = document.createElement('div');
ctxMenu.id = 'ctx-menu';
ctxMenu.style.display = 'none';
document.body.appendChild(ctxMenu);

/**
 * Show a custom context menu at the given viewport position.
 *
 * The menu is repositioned if it would overflow the viewport edges.
 * A `mousedown` on any item fires its action and hides the menu.
 *
 * @param x - Viewport X position for the menu's top-left corner.
 * @param y - Viewport Y position for the menu's top-left corner.
 * @param items - Menu items, each with a `label` and an `action` callback.
 */
export function showContextMenu(x: number, y: number, items: { label: string; action: () => void }[]): void {
  ctxMenu.innerHTML = '';
  for (const item of items) {
    const el = document.createElement('div');
    el.className = 'ctx-menu-item';
    el.textContent = item.label;
    el.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      hideContextMenu();
      item.action();
    });
    ctxMenu.appendChild(el);
  }
  ctxMenu.style.display = 'block';
  ctxMenu.style.left = `${x}px`;
  ctxMenu.style.top  = `${y}px`;
  requestAnimationFrame(() => {
    const r = ctxMenu.getBoundingClientRect();
    if (r.right  > window.innerWidth)  ctxMenu.style.left = `${x - r.width}px`;
    if (r.bottom > window.innerHeight) ctxMenu.style.top  = `${y - r.height}px`;
  });
}

/** Hide the custom context menu. */
export function hideContextMenu(): void {
  ctxMenu.style.display = 'none';
}

document.addEventListener('mousedown', () => hideContextMenu());
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });
