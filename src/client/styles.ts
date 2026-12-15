import css from './theme.css';

function styleVersion(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const CSS_VERSION = styleVersion(css);

function refCount(el: HTMLStyleElement) {
  const n = Number(el.dataset.refs);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Installs the shared stylesheet once per document and returns a disposer.
 *
 * This file is vendored from the repository's shared plugin-ui package so that
 * dsh-translation can be built and distributed as a standalone plugin.
 */
export function installStyles(doc?: Document) {
  const target = doc ?? (typeof document === 'undefined' ? undefined : document);
  if (!target?.head || !target.querySelector || !target.createElement)
    return () => {};
  let el = target.querySelector<HTMLStyleElement>('style[data-dshp-ui="1"]');
  if (!el) {
    el = target.createElement('style');
    el.dataset.dshpUi = '1';
    el.dataset.dshpUiVersion = CSS_VERSION;
    el.textContent = css;
    target.head.append(el);
  } else if (el.dataset.dshpUiVersion !== CSS_VERSION) {
    const previous = el.dataset.dshpUiVersion;
    if (previous)
      console.warn(
        '[plugin-ui] shared stylesheet version mismatch: installed ' +
          previous +
          ', this bundle ' +
          CSS_VERSION +
          '; replacing the shared <style> content once',
      );
    el.dataset.dshpUiVersion = CSS_VERSION;
    el.textContent = css;
  }
  el.dataset.refs = String(refCount(el) + 1);
  let live = true;
  return () => {
    if (!live) return;
    live = false;
    const n = refCount(el) - 1;
    if (n > 0) el.dataset.refs = String(n);
    else el.remove();
  };
}
