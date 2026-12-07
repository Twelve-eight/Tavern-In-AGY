/**
 * Zero-dependency strict allowlist HTML sanitizer & text escaper for host DOM
 * surfaces (Popup / Toastr).
 *
 * - DOM mode (`sanitizeHostHtmlToFragment`) parses into an inert `<template>`
 *   and reconstructs only allowlisted HTML-namespace elements & attributes into
 *   a fresh `DocumentFragment` so callers can `appendChild(fragment)` directly
 *   with zero serialize-then-reparse mXSS surface.
 * - Fallback mode (`sanitizeHostHtmlFallback`) uses a single-pass character-
 *   level HTML5 tokenizer with the same strict tag/attribute/CSS allowlists
 *   and single-decode/single-escape entity handling (zero amplification).
 */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'div', 'span', 'b', 'i', 'u', 's', 'em', 'strong', 'small', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'col', 'colgroup',
  'a', 'img', 'details', 'summary',
  'label', 'input', 'button', 'select', 'option', 'progress', 'meter',
  'kbd', 'mark', 'abbr', 'del', 'ins', 'figure', 'figcaption',
  'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'col']);

/** Tags whose entire element body/subtree must be discarded (rawtext, foreign namespaces, embeds). */
const DROP_CONTENT_TAGS = new Set([
  'script',
  'style',
  'svg',
  'math',
  'iframe',
  'object',
  'applet',
  'noembed',
  'xmp',
  'noframes',
  'plaintext',
  'title',
  'textarea',
  'noscript',
  'template',
  'foreignobject',
  'frameset',
  'portal',
  'head',
]);

/** Void tags outside the allowlist that never have closing tags. */
const DROP_VOID_TAGS = new Set([
  'embed',
  'base',
  'meta',
  'link',
  'frame',
  'param',
  'source',
  'track',
  'area',
  'bgsound',
  'keygen',
]);

const SELF_CLOSABLE_FOREIGN_DROP_TAGS = new Set(['svg', 'math', 'foreignobject']);
const NESTABLE_DROP_TAGS = new Set(['svg', 'math', 'template', 'iframe', 'object', 'noscript', 'foreignobject']);

const ALLOWED_ATTRS = new Set([
  'id',
  'class',
  'title',
  'alt',
  'role',
  'tabindex',
  'type',
  'name',
  'value',
  'placeholder',
  'checked',
  'disabled',
  'readonly',
  'min',
  'max',
  'step',
  'rows',
  'cols',
  'colspan',
  'rowspan',
  'open',
  'href',
  'src',
  'target',
  'rel',
  'width',
  'height',
  'style',
]);

const URL_ATTRS = new Set(['href', 'src']);

const ALLOWED_CSS_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-decoration',
  'text-transform',
  'text-indent',
  'text-overflow',
  'text-shadow',
  'white-space',
  'word-break',
  'overflow-wrap',
  'word-wrap',
  'vertical-align',
  'display',
  'visibility',
  'opacity',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'box-sizing',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin-inline',
  'margin-block',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding-inline',
  'padding-block',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-width',
  'border-style',
  'border-color',
  'border-radius',
  'border-collapse',
  'border-spacing',
  'outline',
  'outline-color',
  'outline-style',
  'outline-width',
  'outline-offset',
  'box-shadow',
  'overflow',
  'overflow-x',
  'overflow-y',
  'flex',
  'flex-direction',
  'flex-wrap',
  'flex-flow',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'justify-content',
  'align-items',
  'align-content',
  'align-self',
  'gap',
  'row-gap',
  'column-gap',
  'order',
  'grid',
  'grid-template-columns',
  'grid-template-rows',
  'grid-column',
  'grid-row',
  'place-items',
  'place-content',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'z-index',
  'float',
  'clear',
  'list-style',
  'list-style-type',
  'list-style-position',
  'cursor',
  'user-select',
  'pointer-events',
  'table-layout',
  'accent-color',
  'object-fit',
  'aspect-ratio',
  'transform',
  'transition',
  'filter',
]);

const HTML_NS = 'http://www.w3.org/1999/xhtml';

export function escapeHtmlText(str: string): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntitiesOnce(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|(amp|lt|gt|quot|apos|colon|tab|newline|nbsp);)/gi,
    (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      }
      if (dec !== undefined) {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      }
      switch (named?.toLowerCase()) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        case 'nbsp':
          return '\u00a0';
        default:
          return full;
      }
    },
  );
}

function isAllowedAttrName(name: string): boolean {
  if (ALLOWED_ATTRS.has(name)) return true;
  if (/^(?:data|aria)-[a-z0-9_-]+$/.test(name)) return true;
  return false;
}

function isSafeUrlValue(raw: string, allowDataImage: boolean): boolean {
  const decoded = decodeHtmlEntitiesOnce(raw);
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
  if (allowDataImage && /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(normalized)) {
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

function decodeCssEscapes(input: string): string {
  // CSS Syntax Level 3: \HEX{1,6} followed by optional single whitespace, or \<non-hex-non-newline>
  return input
    .replace(/\\([0-9a-fA-F]{1,6})[\t\n\f\r ]?/g, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\([^\n\r\f0-9a-fA-F])/g, '$1');
}

function hasDangerousCssToken(text: string): boolean {
  const compact = text.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  return (
    compact.includes('url(') ||
    compact.includes('expression(') ||
    compact.includes('@import') ||
    compact.includes('behavior') ||
    compact.includes('-moz-binding') ||
    compact.includes('javascript:') ||
    compact.includes('vbscript:') ||
    compact.includes('data:') ||
    compact.includes('image-set(') ||
    compact.includes('-webkit-image-set(')
  );
}

export function sanitizeStyleValue(raw: string): string {
  if (!raw) return '';
  const entityDecoded = decodeHtmlEntitiesOnce(raw);
  // 1. Strip CSS comments (both closed and dangling unclosed)
  const noComments = entityDecoded.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\*[\s\S]*$/g, '');
  // 2. Decode CSS backslash escapes and strip control characters
  const unescaped = decodeCssEscapes(noComments).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '');
  if (!unescaped.trim()) return '';
  // 3. Fail-closed on any dangerous construct anywhere in the declaration block
  if (hasDangerousCssToken(unescaped)) return '';
  // 4. Parse declarations and keep only allowlisted safe visual properties
  const safeDeclarations: string[] = [];
  const parts = unescaped.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (!prop || !val) continue;
    if (!ALLOWED_CSS_PROPERTIES.has(prop)) continue;
    if (prop === 'position' && /\bfixed\b/i.test(val)) continue;
    if (/[{}<>\\]/.test(val)) continue;
    if (hasDangerousCssToken(val)) continue;
    safeDeclarations.push(`${prop}: ${val}`);
  }
  return safeDeclarations.join('; ');
}

function buildSanitizedDomNodes(
  srcParent: DocumentFragment | Element,
  outParent: DocumentFragment | Element,
  doc: Document,
): void {
  const children = Array.from(srcParent.childNodes);
  for (const node of children) {
    if (node.nodeType === 3) {
      outParent.appendChild(doc.createTextNode(node.nodeValue ?? ''));
      continue;
    }
    if (node.nodeType !== 1) {
      // Drop comments (8), processing instructions (7), etc.
      continue;
    }
    const el = node as Element;
    // Drop foreign-namespace elements (SVG / MathML) outright to prevent namespace-switch mXSS
    if (el.namespaceURI && el.namespaceURI !== HTML_NS) {
      continue;
    }
    const tag = el.tagName.toLowerCase();
    if (DROP_CONTENT_TAGS.has(tag) || DROP_VOID_TAGS.has(tag)) {
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap benign non-allowlisted wrapper tags (e.g. <font>, <center>, <form>) while sanitizing children
      buildSanitizedDomNodes(el, outParent, doc);
      continue;
    }
    const cleanEl = doc.createElement(tag);
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      if (!isAllowedAttrName(name)) continue;
      if (URL_ATTRS.has(name)) {
        if (!isSafeUrlValue(attr.value, name === 'src')) continue;
        cleanEl.setAttribute(name, attr.value);
        continue;
      }
      if (name === 'style') {
        const safeStyle = sanitizeStyleValue(attr.value);
        if (!safeStyle) continue;
        cleanEl.setAttribute('style', safeStyle);
        continue;
      }
      cleanEl.setAttribute(name, attr.value);
    }
    if (!VOID_TAGS.has(tag)) {
      buildSanitizedDomNodes(el, cleanEl, doc);
    }
    outParent.appendChild(cleanEl);
  }
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d || // '-'
    code === 0x3a || // ':'
    code === 0x5f // '_'
  );
}

function isTagBoundary(input: string, pos: number): boolean {
  if (pos >= input.length) return true;
  const ch = input[pos];
  return ch === '>' || ch === '/' || isAsciiSpace(input.charCodeAt(pos));
}

function consumeTagEnd(input: string, start: number): { end: number; selfClosing: boolean } {
  let i = start;
  const len = input.length;
  let selfClosing = false;
  while (i < len) {
    const ch = input[i];
    if (ch === '>') {
      return { end: i + 1, selfClosing };
    }
    if (ch === '"' || ch === "'") {
      selfClosing = false;
      const quote = ch;
      i += 1;
      while (i < len && input[i] !== quote) i += 1;
      if (i < len) i += 1;
      continue;
    }
    if (ch === '/') {
      selfClosing = true;
    } else if (!isAsciiSpace(input.charCodeAt(i))) {
      selfClosing = false;
    }
    i += 1;
  }
  return { end: len, selfClosing: false };
}

/**
 * Single-pass character-level HTML5 allowlist sanitizer fallback (non-DOM / Node).
 * Handles slash-delimited attributes (`<img/onerror=...>`), stray quotes inside
 * unquoted attributes (`title=a'b`), dangerous tag body stripping, and single-
 * pass entity decoding/escaping without amplification.
 */
export function sanitizeHostHtmlFallback(html: string): string {
  const input = String(html ?? '');
  const len = input.length;
  const out: string[] = [];
  let i = 0;
  let dropUntilTag: string | null = null;
  let dropDepth = 0;

  while (i < len) {
    if (dropUntilTag !== null) {
      if (dropUntilTag === 'plaintext') {
        break;
      }
      const nextLt = input.indexOf('<', i);
      if (nextLt === -1) break;
      i = nextLt;
      // Check matching closing tag: </tagName ...>
      if (i + 2 < len && input[i + 1] === '/') {
        const afterSlash = i + 2;
        if (
          input.slice(afterSlash, afterSlash + dropUntilTag.length).toLowerCase() === dropUntilTag &&
          isTagBoundary(input, afterSlash + dropUntilTag.length)
        ) {
          const closeEnd = input.indexOf('>', afterSlash + dropUntilTag.length);
          i = closeEnd === -1 ? len : closeEnd + 1;
          dropDepth -= 1;
          if (dropDepth <= 0) {
            dropUntilTag = null;
            dropDepth = 0;
          }
          continue;
        }
      }
      // Track nested opening tags for nestable containers (svg, math, template, etc.)
      if (
        NESTABLE_DROP_TAGS.has(dropUntilTag) &&
        i + 1 < len &&
        input.slice(i + 1, i + 1 + dropUntilTag.length).toLowerCase() === dropUntilTag &&
        isTagBoundary(input, i + 1 + dropUntilTag.length)
      ) {
        const { end, selfClosing } = consumeTagEnd(input, i + 1 + dropUntilTag.length);
        i = end;
        if (!selfClosing || !SELF_CLOSABLE_FOREIGN_DROP_TAGS.has(dropUntilTag)) {
          dropDepth += 1;
        }
        continue;
      }
      i += 1;
      continue;
    }

    if (input[i] !== '<') {
      const nextLt = input.indexOf('<', i);
      if (nextLt === -1) {
        out.push(input.slice(i));
        break;
      }
      out.push(input.slice(i, nextLt));
      i = nextLt;
      continue;
    }

    // Now input[i] === '<'
    // 1. HTML comment: <!-- ... --> or <!--> / <!---> / --!>
    if (input.startsWith('<!--', i)) {
      if (input.startsWith('<!-->', i)) {
        i += 5;
        continue;
      }
      if (input.startsWith('<!--->', i)) {
        i += 6;
        continue;
      }
      let cursor = i + 4;
      let closed = false;
      while (cursor < len) {
        if (input.startsWith('-->', cursor)) {
          i = cursor + 3;
          closed = true;
          break;
        }
        if (input.startsWith('--!>', cursor)) {
          i = cursor + 4;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) i = len;
      continue;
    }

    // 2. DOCTYPE / CDATA / bogus comment / processing instruction: <! or <?
    if (i + 1 < len && (input[i + 1] === '!' || input[i + 1] === '?')) {
      const gt = input.indexOf('>', i + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // 3. Closing tag: </tagName ...>
    if (i + 1 < len && input[i + 1] === '/') {
      let j = i + 2;
      if (j < len && isAsciiAlpha(input.charCodeAt(j))) {
        const nameStart = j;
        while (j < len && isTagNameChar(input.charCodeAt(j))) j += 1;
        const tag = input.slice(nameStart, j).toLowerCase();
        const gt = input.indexOf('>', j);
        if (gt === -1) {
          i = len;
          continue;
        }
        i = gt + 1;
        if (ALLOWED_TAGS.has(tag) && !VOID_TAGS.has(tag)) {
          out.push(`</${tag}>`);
        }
        continue;
      }
      // Malformed closing tag (HTML5 bogus comment) — drop through next '>'
      const gt = input.indexOf('>', i + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // 4. Stray '<' not followed by an ASCII letter -> escape as text
    if (i + 1 >= len || !isAsciiAlpha(input.charCodeAt(i + 1))) {
      out.push('&lt;');
      i += 1;
      continue;
    }

    // 5. Opening tag: <tagName ...>
    let j = i + 1;
    const tagStart = j;
    while (j < len && isTagNameChar(input.charCodeAt(j))) j += 1;
    const tag = input.slice(tagStart, j).toLowerCase();

    const cleanAttrs: string[] = [];
    const seenAttrs = new Set<string>();
    let selfClosing = false;
    let foundClose = false;

    while (j < len) {
      // Skip whitespace and '/' attribute separators (HTML5 treats '/' after tag/attr as delimiter)
      while (j < len && (isAsciiSpace(input.charCodeAt(j)) || input[j] === '/')) {
        if (input[j] === '/') selfClosing = true;
        j += 1;
      }
      if (j >= len) break;
      if (input[j] === '>') {
        foundClose = true;
        j += 1;
        break;
      }
      selfClosing = false;
      const attrStart = j;
      while (
        j < len &&
        !isAsciiSpace(input.charCodeAt(j)) &&
        input[j] !== '=' &&
        input[j] !== '>' &&
        input[j] !== '/'
      ) {
        j += 1;
      }
      const rawAttrName = input.slice(attrStart, j);
      while (j < len && isAsciiSpace(input.charCodeAt(j))) j += 1;
      let hasValue = false;
      let rawAttrVal = '';
      if (j < len && input[j] === '=') {
        hasValue = true;
        j += 1;
        while (j < len && isAsciiSpace(input.charCodeAt(j))) j += 1;
        if (j < len && (input[j] === '"' || input[j] === "'")) {
          const quote = input[j];
          j += 1;
          const valStart = j;
          while (j < len && input[j] !== quote) j += 1;
          rawAttrVal = input.slice(valStart, j);
          if (j < len && input[j] === quote) j += 1;
        } else {
          // HTML5 unquoted attribute value terminates ONLY at whitespace or '>'
          const valStart = j;
          while (j < len && !isAsciiSpace(input.charCodeAt(j)) && input[j] !== '>') {
            j += 1;
          }
          rawAttrVal = input.slice(valStart, j);
        }
      }

      if (!rawAttrName) continue;
      const attrName = rawAttrName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag) || seenAttrs.has(attrName) || !isAllowedAttrName(attrName)) {
        continue;
      }

      if (hasValue) {
        const decodedVal = decodeHtmlEntitiesOnce(rawAttrVal);
        if (URL_ATTRS.has(attrName)) {
          if (!isSafeUrlValue(decodedVal, attrName === 'src')) continue;
          seenAttrs.add(attrName);
          cleanAttrs.push(`${attrName}="${escapeHtmlText(decodedVal)}"`);
          continue;
        }
        if (attrName === 'style') {
          const safeStyle = sanitizeStyleValue(decodedVal);
          if (!safeStyle) continue;
          seenAttrs.add(attrName);
          cleanAttrs.push(`style="${escapeHtmlText(safeStyle)}"`);
          continue;
        }
        seenAttrs.add(attrName);
        cleanAttrs.push(`${attrName}="${escapeHtmlText(decodedVal)}"`);
      } else {
        if (URL_ATTRS.has(attrName) || attrName === 'style') continue;
        seenAttrs.add(attrName);
        cleanAttrs.push(attrName);
      }
    }

    i = j;
    // Fail-closed: drop unclosed tag fragments at EOF
    if (!foundClose) continue;

    if (DROP_CONTENT_TAGS.has(tag)) {
      if (!(selfClosing && SELF_CLOSABLE_FOREIGN_DROP_TAGS.has(tag))) {
        dropUntilTag = tag;
        dropDepth = 1;
      }
      continue;
    }
    if (DROP_VOID_TAGS.has(tag) || !ALLOWED_TAGS.has(tag)) {
      continue;
    }

    const attrPart = cleanAttrs.length > 0 ? ' ' + cleanAttrs.join(' ') : '';
    out.push(`<${tag}${attrPart}>`);
  }

  return out.join('');
}

export function canUseTemplateDomSanitizer(doc: Document | undefined): doc is Document {
  if (!doc || typeof doc.createElement !== 'function' || typeof doc.createDocumentFragment !== 'function') {
    return false;
  }
  try {
    const tpl = doc.createElement('template');
    return Boolean(
      tpl &&
        'content' in tpl &&
        tpl.content &&
        typeof tpl.content.childNodes !== 'undefined' &&
        typeof doc.createTextNode === 'function',
    );
  } catch {
    return false;
  }
}

/**
 * Sanitizes untrusted HTML directly into a safe `DocumentFragment` containing
 * freshly created allowlisted HTML-namespace nodes. Callers should append this
 * fragment via `container.appendChild(fragment)` instead of assigning
 * `container.innerHTML`, eliminating serialize-then-reparse mXSS vectors.
 */
export function sanitizeHostHtmlToFragment(html: string, doc: Document): DocumentFragment {
  const input = html == null ? '' : String(html);
  const outFrag = doc.createDocumentFragment();
  if (!input) return outFrag;
  if (canUseTemplateDomSanitizer(doc)) {
    try {
      const tpl = doc.createElement('template');
      tpl.innerHTML = input;
      buildSanitizedDomNodes(tpl.content, outFrag, doc);
      return outFrag;
    } catch {
      // Fall through to fail-closed text/string fallback
    }
  }
  if (typeof doc.createTextNode === 'function') {
    outFrag.appendChild(doc.createTextNode(sanitizeHostHtmlFallback(input)));
  }
  return outFrag;
}

export function sanitizeHostHtml(html: string, doc?: Document): string {
  if (html == null) return '';
  const input = String(html);
  if (!input) return '';
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (canUseTemplateDomSanitizer(targetDoc)) {
    try {
      const frag = sanitizeHostHtmlToFragment(input, targetDoc);
      const box = targetDoc.createElement('div');
      box.appendChild(frag);
      return box.innerHTML;
    } catch {
      // Fall through to fail-closed string sanitizer
    }
  }
  return sanitizeHostHtmlFallback(input);
}
