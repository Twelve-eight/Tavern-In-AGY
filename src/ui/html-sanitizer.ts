/**
 * Zero-dependency strict HTML sanitizer & text escaper for host DOM surfaces
 * (Popup / Toastr). Uses an inert `<template>` DOM walker in browsers and an
 * equivalent fail-closed parser fallback in non-DOM (Node) environments.
 */

const BLOCKED_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'form',
  'noscript',
  'template',
  'foreignobject',
  'style',
  'frame',
  'frameset',
  'portal',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'use',
  'handler',
  'listener',
]);

const URL_ATTRS = new Set([
  'href',
  'src',
  'xlink:href',
  'poster',
  'background',
  'cite',
  'data',
  'action',
  'formaction',
]);

const BLOCKED_ATTRS = new Set([
  'srcdoc',
  'formaction',
  'action',
  'ping',
  'dynsrc',
  'lowsrc',
]);

export function escapeHtmlText(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntitiesForCheck(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&');
}

function isSafeUrlValue(raw: string): boolean {
  const decoded = decodeHtmlEntitiesForCheck(raw);
  // Strip ASCII whitespace & C0/DEL control characters used to obfuscate schemes
  const normalized = decoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!normalized) return true;
  if (
    normalized.startsWith('#') ||
    normalized.startsWith('/') ||
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('?')
  ) {
    return !normalized.startsWith('//');
  }
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('mailto:') ||
    normalized.startsWith('tel:')
  ) {
    return true;
  }
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(normalized)) {
    return true;
  }
  // Reject any explicit scheme (anything with `:` before `/`, `?`, `#`), including javascript:, vbscript:, data:text/html, file:
  const colonIdx = normalized.indexOf(':');
  if (colonIdx !== -1) {
    const slashIdx = normalized.search(/[/?#]/);
    if (slashIdx === -1 || colonIdx < slashIdx) {
      return false;
    }
  }
  return true;
}

function sanitizeStyleValue(raw: string): string {
  const decoded = decodeHtmlEntitiesForCheck(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (
    compact.includes('expression(') ||
    compact.includes('javascript:') ||
    compact.includes('vbscript:') ||
    compact.includes('@import') ||
    compact.includes('behavior:') ||
    compact.includes('-moz-binding:') ||
    /url\(['"]?(?:javascript|vbscript|data:text\/html|data:image\/svg)/i.test(compact)
  ) {
    return '';
  }
  return raw;
}

function sanitizeDomNodeTree(root: DocumentFragment | Element): void {
  const children = Array.from(root.childNodes);
  for (const node of children) {
    if (node.nodeType === 8) {
      // Remove HTML comments to avoid parser differentials
      node.parentNode?.removeChild(node);
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (BLOCKED_TAGS.has(tag)) {
      el.parentNode?.removeChild(el);
      continue;
    }
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || BLOCKED_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (URL_ATTRS.has(name)) {
        if (!isSafeUrlValue(attr.value)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'style') {
        const safeStyle = sanitizeStyleValue(attr.value);
        if (!safeStyle) {
          el.removeAttribute(attr.name);
        }
      }
    }
    sanitizeDomNodeTree(el);
  }
}

const BLOCKED_TAG_PATTERN = Array.from(BLOCKED_TAGS).join('|');
const PAIRED_BLOCKED_RE = new RegExp(
  `<(${BLOCKED_TAG_PATTERN})(?=[\\s/>])[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  'gi',
);
const SINGLE_BLOCKED_RE = new RegExp(
  `<\\/?(?:${BLOCKED_TAG_PATTERN})(?=[\\s/>])[^>]*\\/?>`,
  'gi',
);

function sanitizeAttributesFallback(attrText: string): string {
  const out: string[] = [];
  const attrRe = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    const rawName = match[1];
    if (!rawName || rawName === '/') continue;
    const name = rawName.toLowerCase();
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    if (name.startsWith('on') || BLOCKED_ATTRS.has(name)) continue;
    if (URL_ATTRS.has(name)) {
      if (!isSafeUrlValue(val)) continue;
    }
    if (name === 'style') {
      if (!sanitizeStyleValue(val)) continue;
    }
    if (hasValue) {
      out.push(`${rawName}="${escapeHtmlText(val)}"`);
    } else {
      out.push(rawName);
    }
  }
  return out.length > 0 ? ' ' + out.join(' ') : '';
}

export function sanitizeHostHtmlFallback(html: string): string {
  let current = String(html ?? '');
  for (let pass = 0; pass < 8; pass += 1) {
    const prev = current;
    // Strip HTML comments
    current = current.replace(/<!--[\s\S]*?-->/g, '');
    // Strip paired and standalone blocked elements
    current = current.replace(PAIRED_BLOCKED_RE, '');
    current = current.replace(SINGLE_BLOCKED_RE, '');
    // Sanitize remaining opening tags' attributes
    current = current.replace(
      /<([a-zA-Z][a-zA-Z0-9:-]*)(\s+(?:[^>"']|"[^"]*"|'[^']*')*)?(\s*\/?)>/g,
      (_full, tagName: string, rawAttrs: string | undefined, selfClose: string) => {
        const lower = tagName.toLowerCase();
        if (BLOCKED_TAGS.has(lower)) return '';
        const cleanAttrs = rawAttrs ? sanitizeAttributesFallback(rawAttrs) : '';
        return `<${tagName}${cleanAttrs}${selfClose}>`;
      },
    );
    if (current === prev) break;
  }
  // Fail-closed: strip any dangling unclosed dangerous tag fragment at EOF
  const danglingRe = new RegExp(`<\\/?(?:${BLOCKED_TAG_PATTERN})(?=[\\s/>]|$)[\\s\\S]*$`, 'i');
  current = current.replace(danglingRe, '');
  return current;
}

export function sanitizeHostHtml(html: string, doc?: Document): string {
  if (html == null) return '';
  const input = String(html);
  if (!input) return '';
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (targetDoc && typeof targetDoc.createElement === 'function') {
    try {
      const tpl = targetDoc.createElement('template');
      if (tpl && 'content' in tpl && tpl.content && typeof tpl.content.childNodes !== 'undefined') {
        tpl.innerHTML = input;
        sanitizeDomNodeTree(tpl.content);
        return tpl.innerHTML;
      }
    } catch {
      // Fall through to fail-closed string sanitizer
    }
  }
  return sanitizeHostHtmlFallback(input);
}
