const LAYOUT_ATTR = 'data-lexhalo-layout';
const RESTORE_ATTR = 'data-lexhalo-restore';

const OWN_TRANSLATION_NODES =
  '[data-lexhalo-node="translation"],[data-lexhalo-node="loading"],[data-lexhalo-node="seg-error"],[data-lexhalo-node="hover"],[data-lexhalo-node="break"]';

const STOP_ANCESTOR_TAGS = new Set([
  'BODY',
  'HTML',
  'MAIN',
  'ARTICLE',
  'SECTION',
  'NAV',
  'ASIDE',
  'HEADER',
  'FOOTER',
  'TABLE',
  'TBODY',
  'THEAD',
  'TR',
  'UL',
  'OL',
]);

function isFlowLayoutDisplay(display: string): boolean {
  return (
    display === 'flex' ||
    display === 'inline-flex' ||
    display === 'grid' ||
    display === 'inline-grid'
  );
}

function liftClamp(el: HTMLElement, style: CSSStyleDeclaration, mode: 'line' | 'clamp'): void {
  if (el.hasAttribute(LAYOUT_ATTR)) return;
  const restore: [string, string][] = [];
  const override = (prop: string, value: string) => {
    restore.push([prop, el.style.getPropertyValue(prop)]);
    el.style.setProperty(prop, value);
  };
  if (mode === 'line' && (style.whiteSpace === 'nowrap' || style.whiteSpace === 'pre')) {
    override('white-space', 'normal');
  }
  const clamp = style.getPropertyValue('-webkit-line-clamp').trim();
  if (clamp && clamp !== 'none' && clamp !== '0') {
    override('-webkit-line-clamp', 'unset');
    override('max-height', 'none');
    if (style.overflow !== 'visible') override('overflow', 'visible');
  }
  if (mode === 'clamp' && restore.length === 0) return;
  el.setAttribute(LAYOUT_ATTR, mode);
  if (restore.length > 0) el.setAttribute(RESTORE_ATTR, JSON.stringify(restore));
}

function releaseSingleElement(el: Element): void {
  if (!(el instanceof HTMLElement) || !el.hasAttribute(LAYOUT_ATTR)) return;
  if (el.querySelector(OWN_TRANSLATION_NODES)) return;
  const raw = el.getAttribute(RESTORE_ATTR);
  if (raw) {
    const pairs = JSON.parse(raw) as [string, string][];
    for (const [prop, value] of pairs) {
      if (value) el.style.setProperty(prop, value);
      else el.style.removeProperty(prop);
    }
  }
  el.removeAttribute(RESTORE_ATTR);
  el.removeAttribute(LAYOUT_ATTR);
}

/** 解除单行截断及外层卡片裁切，让换行后的译文留在同一段里。 */
export function fitHost(el: Element): void {
  if (!(el instanceof HTMLElement)) return;
  const view = el.ownerDocument.defaultView;
  if (!view) return;
  liftClamp(el, view.getComputedStyle(el), 'line');

  let parent = el.parentElement;
  for (let depth = 0; depth < 2 && parent; depth += 1) {
    if (!(parent instanceof HTMLElement) || STOP_ANCESTOR_TAGS.has(parent.tagName.toUpperCase())) {
      break;
    }
    const pStyle = view.getComputedStyle(parent);
    if (!isFlowLayoutDisplay(pStyle.display)) {
      liftClamp(parent, pStyle, 'clamp');
    }
    parent = parent.parentElement;
  }
}

/** 译文节点都移除后，交还被改过的排版。 */
export function releaseHost(el: Element): void {
  releaseSingleElement(el);
  let parent = el.parentElement;
  for (let depth = 0; depth < 2 && parent; depth += 1) {
    if (parent.getAttribute(LAYOUT_ATTR) === 'clamp') {
      releaseSingleElement(parent);
    }
    parent = parent.parentElement;
  }
}
