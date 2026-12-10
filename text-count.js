'use strict';
const marked = require('./public/vendor/marked.min.js');
const reader = require('./public/reader');

let parse5;
try { parse5 = require('parse5'); } catch { parse5 = null; }
let jsdomMod;
function getJSDOM() {
  if (!jsdomMod) jsdomMod = require('jsdom').JSDOM;
  return jsdomMod;
}

const DATA_URI_RE = /data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}/gi;
const SKIP_TEXT_TAGS = new Set([
  'img', 'video', 'audio', 'source', 'script', 'style', 'noscript', 'template',
  'iframe', 'object', 'embed', 'form', 'input', 'button', 'link', 'meta', 'svg', 'math',
]);
const SKIP_TEXT_SELECTOR = [...SKIP_TEXT_TAGS].join(',');

// Count one code point per surrogate pair without allocating an array per document.
function visibleLength(text) {
  return text.replace(/\s+/g, '').replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, 'x').length;
}

// Single-pass Markdown -> HTML5 fragment analysis for both cover extraction and
// visible character counting. Large base64 payloads are substituted before
// Markdown/HTML parsing so multi-megabyte embedded images never stall the parser.
function analyze(content, { needCovers = true } = {}) {
  const prepared = reader.prepare(content);
  const dataUris = [];
  let compact;
  let token = '';
  let restoreRe = null;

  if (needCovers) {
    token = 'ATLASB64TOKEN';
    while (prepared.includes(token)) token += 'X';
    compact = prepared.replace(DATA_URI_RE, (match) => {
      const idx = dataUris.length;
      dataUris.push(match);
      return match.slice(0, match.indexOf(',') + 1) + token + idx + 'END';
    });
    if (dataUris.length) {
      restoreRe = new RegExp(`data:(?:image|audio|video)/[a-z0-9.+-]+;base64,${token}(\\d+)END`, 'gi');
    }
  } else {
    compact = prepared.replace(DATA_URI_RE, '');
  }

  const html = marked.parse(compact);
  const coverSources = [];

  if (parse5) {
    const fragment = parse5.parseFragment(html);
    const texts = [];
    function walk(node, skipText) {
      if (!node) return;
      if (node.nodeName === '#text') {
        if (!skipText && node.value) texts.push(node.value);
        return;
      }
      const tag = node.tagName;
      if (needCovers && tag === 'img' && node.namespaceURI === 'http://www.w3.org/1999/xhtml' && node.attrs) {
        const srcAttr = node.attrs.find(a => a.name === 'src');
        if (srcAttr) {
          let value = srcAttr.value;
          if (restoreRe && value.includes(token)) {
            value = value.replace(restoreRe, (_, i) => dataUris[Number(i)]);
          }
          coverSources.push(value);
        }
      }
      const nextSkip = skipText || (tag && SKIP_TEXT_TAGS.has(tag));
      if (node.childNodes) {
        for (const child of node.childNodes) walk(child, nextSkip);
      }
    }
    walk(fragment, false);
    let text = texts.join('');
    if (restoreRe && text.includes(token)) text = text.replace(restoreRe, '');
    return { chars: visibleLength(text), coverSources };
  }

  const JSDOM = getJSDOM();
  const fragment = JSDOM.fragment(html);
  if (needCovers && /<img[\s>]/i.test(html)) {
    for (const img of fragment.querySelectorAll('img[src]')) {
      let value = img.getAttribute('src');
      if (restoreRe && value.includes(token)) {
        value = value.replace(restoreRe, (_, i) => dataUris[Number(i)]);
      }
      coverSources.push(value);
    }
  }
  fragment.querySelectorAll(SKIP_TEXT_SELECTOR).forEach(el => el.remove());
  let text = fragment.textContent;
  if (restoreRe && text.includes(token)) text = text.replace(restoreRe, '');
  return { chars: visibleLength(text), coverSources };
}

// Count visible body characters, including punctuation and code, excluding
// whitespace, metadata, Markdown syntax, media payloads and link destinations.
function textCount(content) {
  return analyze(content, { needCovers: false }).chars;
}

textCount.analyze = analyze;
module.exports = textCount;
