// Shared XSS-safe WhatsApp rich-text formatter for bubbles, quoted cards, banners, previews & live composer.
// Supports *bold*, **bold**, _italic_, ~strikethrough~, `inline code`, ```code blocks```, > quotes, links, and @mentions.

import { el } from './dom.js';

const INLINE_TOKEN_RE = /(https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+)|`([^`\n]+)`|(@\d{6,15})|(?<=^|[\s([{"'.,!?;:\-])(\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*|\*([^\s*](?:[^*\n]*[^\s*])?)\*|_([^\s_](?:[^_\n]*[^\s_])?)_|~([^\s~](?:[^~\n]*[^\s~])?)~)(?=$|[\s)\]}"'.,!?;:\-])/g;

const COMPOSER_INLINE_RE = /```([\s\S]+?)```|`([^`\n]+)`|(?<=^|[\s([{"'.,!?;:\-])(\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*|\*([^\s*](?:[^*\n]*[^\s*])?)\*|_([^\s_](?:[^_\n]*[^\s_])?)_|~([^\s~](?:[^~\n]*[^\s~])?)~)(?=$|[\s)\]}"'.,!?;:\-])/g;

function trimUrlTrailing(rawUrl) {
  let url = rawUrl;
  let trail = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if ('.,;:!?'.includes(last)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else if (last === ')' && (url.split('(').length - 1) < (url.split(')').length - 1)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else if (last === ']' && (url.split('[').length - 1) < (url.split(']').length - 1)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, trail };
}

export function appendInlineFormatted(parent, text, mentionMap = null, depth = 0, opts = null) {
  if (!text) return;
  if (depth > 3) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const plainLinks = Boolean(opts && opts.plainLinks);
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');
  let lastIdx = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    if (match[1]) {
      const { url, trail } = trimUrlTrailing(match[1]);
      if (plainLinks) {
        parent.appendChild(document.createTextNode(url));
      } else {
        const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
        const a = document.createElement('a');
        a.className = 'msg-link';
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = url;
        a.addEventListener('click', (ev) => ev.stopPropagation());
        parent.appendChild(a);
      }
      if (trail) parent.appendChild(document.createTextNode(trail));
    } else if (match[2] != null) {
      parent.appendChild(el('code', 'wa-code', match[2]));
    } else if (match[3]) {
      const d = match[3].slice(1);
      const info = mentionMap && mentionMap[d];
      const label = info?.name ? `@${info.name}` : match[3];
      parent.appendChild(el('span', info?.isMe ? 'mention mention-me' : 'mention', label));
    } else if (match[5] != null || match[6] != null) {
      const strong = document.createElement('strong');
      appendInlineFormatted(strong, match[5] != null ? match[5] : match[6], mentionMap, depth + 1, opts);
      parent.appendChild(strong);
    } else if (match[7] != null) {
      const em = document.createElement('em');
      appendInlineFormatted(em, match[7], mentionMap, depth + 1, opts);
      parent.appendChild(em);
    } else if (match[8] != null) {
      const del = document.createElement('del');
      appendInlineFormatted(del, match[8], mentionMap, depth + 1, opts);
      parent.appendChild(del);
    }
    lastIdx = re.lastIndex;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

export function setFormattedSingleLine(target, text, mentionMap = null) {
  if (!target) return;
  const single = String(text || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (target.dataset.fmtRaw === single) return;
  target.dataset.fmtRaw = single;
  target.textContent = '';
  if (single) appendInlineFormatted(target, single, mentionMap, 0, { plainLinks: true });
}

function appendComposerInline(parent, text, depth = 0) {
  let matched = false;
  if (!text) return false;
  if (depth > 3) {
    parent.appendChild(document.createTextNode(text));
    return false;
  }
  const re = new RegExp(COMPOSER_INLINE_RE.source, 'g');
  let lastIdx = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    matched = true;
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    if (match[1] != null) {
      parent.appendChild(el('span', 'fmt-mark', '```'));
      parent.appendChild(el('span', 'fmt-code', match[1]));
      parent.appendChild(el('span', 'fmt-mark', '```'));
    } else if (match[2] != null) {
      parent.appendChild(el('span', 'fmt-mark', '`'));
      parent.appendChild(el('span', 'fmt-code', match[2]));
      parent.appendChild(el('span', 'fmt-mark', '`'));
    } else if (match[4] != null) {
      parent.appendChild(el('span', 'fmt-mark', '**'));
      const s = el('span', 'fmt-bold');
      appendComposerInline(s, match[4], depth + 1);
      parent.appendChild(s);
      parent.appendChild(el('span', 'fmt-mark', '**'));
    } else if (match[5] != null) {
      parent.appendChild(el('span', 'fmt-mark', '*'));
      const s = el('span', 'fmt-bold');
      appendComposerInline(s, match[5], depth + 1);
      parent.appendChild(s);
      parent.appendChild(el('span', 'fmt-mark', '*'));
    } else if (match[6] != null) {
      parent.appendChild(el('span', 'fmt-mark', '_'));
      const s = el('span', 'fmt-italic');
      appendComposerInline(s, match[6], depth + 1);
      parent.appendChild(s);
      parent.appendChild(el('span', 'fmt-mark', '_'));
    } else if (match[7] != null) {
      parent.appendChild(el('span', 'fmt-mark', '~'));
      const s = el('span', 'fmt-strike');
      appendComposerInline(s, match[7], depth + 1);
      parent.appendChild(s);
      parent.appendChild(el('span', 'fmt-mark', '~'));
    }
    lastIdx = re.lastIndex;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
  return matched;
}

// Renders live WhatsApp formatting into the mirror backdrop while preserving every single
// character offset 1:1 with the underlying <textarea> (zero cursor drift!).
export function renderComposerPreview(previewEl, text) {
  if (!previewEl) return false;
  const raw = String(text || '');
  if (!raw) {
    previewEl.textContent = '';
    return false;
  }
  const frag = document.createDocumentFragment();
  let hasFmt = false;
  const fenceRe = /```([\s\S]+?)```/g;
  let lastIdx = 0;
  let fm;

  const appendPlainBlock = (chunk, atStart) => {
    const lines = chunk.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) frag.appendChild(document.createTextNode('\n'));
      const line = lines[i];
      const lineStartsLine = i > 0 || atStart;
      if (lineStartsLine && /^>\s/.test(line)) {
        hasFmt = true;
        frag.appendChild(el('span', 'fmt-mark', line.slice(0, 2)));
        const qSpan = el('span', 'fmt-quote');
        appendComposerInline(qSpan, line.slice(2), 0);
        frag.appendChild(qSpan);
      } else {
        if (appendComposerInline(frag, line, 0)) hasFmt = true;
      }
    }
  };

  while ((fm = fenceRe.exec(raw)) !== null) {
    if (fm.index > lastIdx) {
      appendPlainBlock(raw.slice(lastIdx, fm.index), lastIdx === 0 || raw[lastIdx - 1] === '\n');
    }
    hasFmt = true;
    frag.appendChild(el('span', 'fmt-mark', '```'));
    frag.appendChild(el('span', 'fmt-code', fm[1]));
    frag.appendChild(el('span', 'fmt-mark', '```'));
    lastIdx = fenceRe.lastIndex;
  }
  if (lastIdx < raw.length) {
    appendPlainBlock(raw.slice(lastIdx), lastIdx === 0 || raw[lastIdx - 1] === '\n');
  }
  if (raw.endsWith('\n')) frag.appendChild(document.createTextNode('\u200B'));
  if (!hasFmt) {
    previewEl.textContent = '';
    return false;
  }
  previewEl.textContent = '';
  previewEl.appendChild(frag);
  return true;
}
