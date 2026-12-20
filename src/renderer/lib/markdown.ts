import DOMPurify from 'dompurify';
import { marked } from 'marked';

const ALLOWED_TAGS = [
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'code',
  'del',
  'details',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'input',
  'kbd',
  'li',
  'ol',
  'p',
  'pre',
  's',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
];

const ALLOWED_ATTR = [
  'alt',
  'checked',
  'class',
  'disabled',
  'href',
  'rel',
  'src',
  'target',
  'title',
  'type',
];

const FORBID_TAGS = [
  'base',
  'button',
  'embed',
  'form',
  'iframe',
  'link',
  'math',
  'meta',
  'noscript',
  'object',
  'script',
  'select',
  'style',
  'svg',
  'template',
  'textarea',
];

const FORBID_ATTR = ['formaction', 'srcdoc', 'style', 'xlink:href'];

let hooksInstalled = false;

function isSafeUrl(raw: string, allowRasterDataImage: boolean): boolean {
  // Strip ASCII control characters & whitespace before protocol inspection
  const normalized = raw.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith('#') || normalized.startsWith('/') || normalized.startsWith('./') || normalized.startsWith('../')) {
    return !normalized.startsWith('//');
  }
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('mailto:')
  ) {
    return true;
  }
  if (
    allowRasterDataImage &&
    /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

function ensureHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();

    // Only allow disabled checkboxes from GFM task lists
    if (tag === 'input') {
      const type = (node.getAttribute('type') || '').toLowerCase();
      if (type !== 'checkbox') {
        node.remove();
        return;
      }
      node.setAttribute('disabled', '');
    }

    if (node.hasAttribute('href')) {
      const href = node.getAttribute('href') || '';
      if (!isSafeUrl(href, false)) {
        node.removeAttribute('href');
      } else if (tag === 'a') {
        node.setAttribute('rel', 'noopener noreferrer');
        node.setAttribute('target', '_blank');
      }
    }

    if (node.hasAttribute('src')) {
      const src = node.getAttribute('src') || '';
      if (!isSafeUrl(src, tag === 'img')) {
        node.removeAttribute('src');
      }
    }
  });
}

export function sanitizeMarkdownHtml(rawHtml: string): string {
  ensureHooks();
  return DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    SAFE_FOR_TEMPLATES: true,
    RETURN_TRUSTED_TYPE: false,
  });
}

export function renderSafeMarkdown(markdown: string): string {
  const raw = marked.parse(markdown, { async: false, gfm: true, breaks: true });
  return sanitizeMarkdownHtml(typeof raw === 'string' ? raw : '');
}
