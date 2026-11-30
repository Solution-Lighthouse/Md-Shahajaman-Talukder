/* =========================================================
   ST. CONTROL — rich text editor for blog + diary bodies.
   WYSIWYG on the surface, Markdown in the hidden textarea.
   No CDN, no dependencies. Output matches the public site's
   renderMarkdown() syntax so posts look identical after saving.
   ========================================================= */
(function () {
  'use strict';

  const $ = (selector, root) => (root || document).querySelector(selector);
  const editors = {};
  let hooks = {};
  let initialized = false;
  let insertState = null;

  /* ---------------------------------------------------------
     Markdown -> HTML (for the contentEditable surface)
     --------------------------------------------------------- */

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(value) {
    const raw = String(value || '').trim().replace(/\\/g, '/');
    if (!raw || /^\/\//.test(raw)) return '#';
    return /^(https?:\/\/|mailto:|\/(?!\/)|#|\.\/|\.\.\/)/i.test(raw) ? raw : '#';
  }

  function isValidLinkUrl(value, clean) {
    return clean !== '#' || String(value || '').trim() === '#';
  }

  function inlineMdToHtml(text) {
    let out = escapeHtml(text);
    out = out.replace(/\[(video|audio):([^\]]*)\]\(([^)\s]+)\)/gi,
      (_, type, label, url) => {
        const tag = type.toLowerCase();
        return '<' + tag + ' controls preload="metadata" title="' + escapeHtml(label.trim()) +
          '" src="' + escapeHtml(safeUrl(url)) + '"></' + tag + '>';
      });
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
      (_, alt, url) => '<img src="' + escapeHtml(safeUrl(url)) + '" alt="' + alt + '" />');
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,
      (_, label, url) => '<a href="' + escapeHtml(safeUrl(url)) + '" target="_blank" rel="noopener">' + label + '</a>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/(^|[^_])_([^_]+)_/g, '$1<em>$2</em>');
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    return out;
  }

  function markdownToHtml(markdown) {
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      const embed = line.match(/^\s*\[(video|audio):([^\]]*)\]\(([^)\s]+)\)\s*$/i);
      if (embed) {
        const tag = embed[1].toLowerCase();
        out.push('<' + tag + ' controls preload="metadata" title="' + escapeHtml(embed[2].trim()) +
          '" src="' + escapeHtml(safeUrl(embed[3])) + '"></' + tag + '>');
        i += 1;
        continue;
      }

      if (/^\s*```/.test(line)) {
        const code = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
        continue;
      }
      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { out.push('<hr>'); i += 1; continue; }

      const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        out.push('<h' + level + '>' + inlineMdToHtml(heading[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(inlineMdToHtml(lines[i].replace(/^\s*>\s?/, '')));
          i += 1;
        }
        out.push('<blockquote>' + quote.join('<br>') + '</blockquote>');
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push('<li>' + inlineMdToHtml(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>');
          i += 1;
        }
        out.push('<ul>' + items.join('') + '</ul>');
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push('<li>' + inlineMdToHtml(lines[i].replace(/^\s*\d+\.\s+/, '')) + '</li>');
          i += 1;
        }
        out.push('<ol>' + items.join('') + '</ol>');
        continue;
      }
      if (!line.trim()) { i += 1; continue; }

      const paragraph = [inlineMdToHtml(line.trim())];
      i += 1;
      while (i < lines.length && lines[i].trim() &&
             !/^\s*(#{1,6}\s|>|[-*+]\s|\d+\.\s|```|---+|\*\*\*+|\[(?:video|audio):)/i.test(lines[i])) {
        paragraph.push(inlineMdToHtml(lines[i].trim()));
        i += 1;
      }
      out.push('<p>' + paragraph.join('<br>') + '</p>');
    }
    return out.join('');
  }

  /* ---------------------------------------------------------
     HTML -> Markdown (on every edit, into the hidden textarea)
     --------------------------------------------------------- */

  function inlineHtmlToMd(node) {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue || '').replace(/\u00a0/g, ' ');
    if (node.nodeType !== 1) return '';

    const tag = node.tagName.toLowerCase();
    const kids = () => Array.from(node.childNodes).map(inlineHtmlToMd).join('');
    const trimmed = () => kids().replace(/^\s+/, '').replace(/\s+$/, '');

    if (tag === 'br') return '\n';
    if (tag === 'strong' || tag === 'b') return '**' + trimmed() + '**';
    if (tag === 'em' || tag === 'i') return '*' + trimmed() + '*';
    if (tag === 'code') return '`' + kids().replace(/\n/g, ' ').trim() + '`';
    if (tag === 'a') return '[' + (trimmed() || node.getAttribute('href') || '') + '](' + (node.getAttribute('href') || '#') + ')';
    if (tag === 'img') return '![' + (node.getAttribute('alt') || '') + '](' + (node.getAttribute('src') || '') + ')';
    if (tag === 'video' || tag === 'audio') {
      const label = (node.getAttribute('title') || (tag === 'video' ? 'Video' : 'Audio')).replace(/[\[\]]/g, '');
      return '[' + tag + ': ' + label + '](' + (node.getAttribute('src') || '') + ')';
    }
    if (tag === 'script' || tag === 'style') return '';
    return kids();
  }

  function blockHtmlToMd(node, depth) {
    const pad = '  '.repeat(depth || 0);
    if (node.nodeType !== 1) {
      const text = inlineHtmlToMd(node).trim();
      return text ? pad + text : '';
    }

    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') return '';
    if (tag === 'video' || tag === 'audio') return pad + inlineHtmlToMd(node).trim();
    if (tag === 'hr') return '---';
    if (tag === 'br') return '';
    if (/^h[1-6]$/.test(tag)) return pad + '#'.repeat(Number(tag[1])) + ' ' + inlineHtmlToMd(node).trim();

    if (tag === 'blockquote') {
      const inner = Array.from(node.childNodes).map((child) => blockHtmlToMd(child, 0)).filter(Boolean).join('\n');
      return inner.split('\n').map((line) => pad + '> ' + line).join('\n');
    }
    if (tag === 'ul' || tag === 'ol') {
      const lines = [];
      Array.from(node.children).forEach((item, index) => {
        const marker = tag === 'ul' ? '- ' : (index + 1) + '. ';
        const inline = [];
        const nested = [];
        Array.from(item.childNodes).forEach((child) => {
          const childTag = child.nodeType === 1 ? child.tagName.toLowerCase() : '';
          if (/^(ul|ol|pre|blockquote|p|div|h[1-6])$/.test(childTag)) nested.push(blockHtmlToMd(child, (depth || 0) + 1));
          else inline.push(inlineHtmlToMd(child));
        });
        lines.push(pad + marker + inline.join('').replace(/\n/g, ' ').trim());
        nested.forEach((block) => lines.push(block));
      });
      return lines.join('\n');
    }
    if (tag === 'pre') {
      const code = $('code', node) || node;
      return pad + '```\n' + String(code.textContent || '').replace(/\n$/, '') + '\n```';
    }
    if (tag === 'p' || tag === 'div') {
      const nested = [];
      const inline = [];
      Array.from(node.childNodes).forEach((child) => {
        const childTag = child.nodeType === 1 ? child.tagName.toLowerCase() : '';
        if (/^(ul|ol|pre|blockquote|h[1-6]|table|p|div)$/.test(childTag)) nested.push(blockHtmlToMd(child, depth));
        else inline.push(inlineHtmlToMd(child));
      });
      const text = inline.join('').replace(/\n/g, ' ').trim();
      return [text, ...nested].filter(Boolean).join('\n');
    }
    if (tag === 'table') {
      return Array.from(node.querySelectorAll('tr')).map((row) =>
        pad + '| ' + Array.from(row.children).map((cell) => inlineHtmlToMd(cell).trim()).join(' | ') + ' |'
      ).join('\n');
    }
    return inlineHtmlToMd(node).trim();
  }

  function isBlockNode(node) {
    return node.nodeType === 1 &&
      /^(p|div|h[1-6]|ul|ol|li|blockquote|pre|hr|table|section|article|figure|header|footer|aside|video|audio)$/.test(node.tagName.toLowerCase());
  }

  function htmlToMarkdown(root) {
    const blocks = [];
    let inline = [];
    const flush = () => {
      if (!inline.length) return;
      const text = inline.map(inlineHtmlToMd).join('').replace(/\n/g, ' ').trim();
      if (text) blocks.push(text);
      inline = [];
    };

    Array.from(root.childNodes).forEach((node) => {
      if (isBlockNode(node)) {
        flush();
        const block = blockHtmlToMd(node, 0);
        if (block) blocks.push(block);
      } else {
        inline.push(node);
      }
    });
    flush();

    return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
  }

  /* ---------------------------------------------------------
     Editor state + sync
     --------------------------------------------------------- */

  function applyMode(editor) {
    const visual = editor.mode === 'visual';
    editor.surface.hidden = !visual;
    editor.source.hidden = visual;
    editor.toolbar.classList.toggle('is-source', !visual);
    editor.toolbar.querySelectorAll('button').forEach((button) => {
      button.disabled = !visual && button.dataset.cmd !== 'source';
    });
    const toggle = $('[data-cmd="source"]', editor.toolbar);
    if (toggle) {
      toggle.textContent = visual ? 'MD' : 'Visual';
      toggle.title = visual ? 'Edit Markdown source' : 'Back to visual editor';
      toggle.setAttribute('aria-pressed', String(!visual));
    }
  }

  function sync(key) {
    const editor = editors[key];
    if (editor && editor.mode === 'visual') editor.source.value = htmlToMarkdown(editor.surface);
  }

  function getMarkdown(key) {
    sync(key);
    return editors[key] ? editors[key].source.value : '';
  }

  function setMarkdown(key, markdown) {
    const editor = editors[key];
    if (!editor) return;
    const value = String(markdown || '');
    editor.source.value = value;
    editor.surface.innerHTML = markdownToHtml(value);
    editor.savedRange = null;
    editor.mode = 'visual';
    applyMode(editor);
  }

  function saveRange(editor) {
    const selection = window.getSelection();
    if (selection && selection.rangeCount && editor.surface.contains(selection.anchorNode)) {
      editor.savedRange = selection.getRangeAt(0).cloneRange();
    } else {
      editor.savedRange = null;
    }
  }

  function restoreRange(editor) {
    editor.surface.focus();
    const selection = window.getSelection();
    selection.removeAllRanges();
    if (editor.savedRange && editor.surface.contains(editor.savedRange.commonAncestorContainer)) {
      selection.addRange(editor.savedRange);
    } else {
      const range = document.createRange();
      range.selectNodeContents(editor.surface);
      range.collapse(false);
      selection.addRange(range);
    }
  }

  function runCommand(editor, cmd, value) {
    if (editor.mode !== 'visual') return;
    editor.surface.focus();
    if (cmd === 'code') {
      document.execCommand('insertHTML', false, '<code>code</code>');
    } else if (cmd === 'codeblock') {
      document.execCommand('insertHTML', false, '<pre><code>code here</code></pre><p><br></p>');
    } else if (cmd === 'formatBlock') {
      try {
        document.execCommand('formatBlock', false, '<' + value + '>');
      } catch (error) {
        document.execCommand('formatBlock', false, value);
      }
    } else {
      document.execCommand(cmd, false, value);
    }
    sync(editor.key);
  }

  /* ---------------------------------------------------------
     Toolbar
     --------------------------------------------------------- */

  const TOOLBAR = [
    { cmd: 'bold', label: '<strong>B</strong>', title: 'Bold (Ctrl+B)' },
    { cmd: 'italic', label: '<em>I</em>', title: 'Italic (Ctrl+I)' },
    { sep: true },
    { cmd: 'formatBlock', value: 'h1', label: 'H1', title: 'Heading' },
    { cmd: 'formatBlock', value: 'h2', label: 'H2', title: 'Subheading' },
    { cmd: 'formatBlock', value: 'p', label: '¶', title: 'Normal paragraph' },
    { sep: true },
    { cmd: 'insertUnorderedList', label: '•', title: 'Bullet list' },
    { cmd: 'insertOrderedList', label: '1.', title: 'Numbered list' },
    { cmd: 'formatBlock', value: 'blockquote', label: '❝', title: 'Quote' },
    { sep: true },
    { cmd: 'code', label: '&lt;/&gt;', title: 'Inline code' },
    { cmd: 'codeblock', label: '{ }', title: 'Code block' },
    { cmd: 'insertHorizontalRule', label: '—', title: 'Divider' },
    { sep: true },
    { cmd: 'link', label: 'Link', title: 'Insert link' },
    { cmd: 'image', label: 'Image', title: 'Insert image' },
    { cmd: 'media', label: 'Media', title: 'Insert media or link' },
    { sep: true },
    { cmd: 'undo', label: '↶', title: 'Undo' },
    { cmd: 'redo', label: '↷', title: 'Redo' },
    { sep: true },
    { cmd: 'source', label: 'MD', title: 'Edit Markdown source' }
  ];

  function buildToolbar(editor) {
    editor.toolbar.innerHTML = TOOLBAR.map((item) => {
      if (item.sep) return '<span class="editor-sep" aria-hidden="true"></span>';
      const value = item.value ? ' data-value="' + item.value + '"' : '';
      return '<button type="button" class="editor-tool" data-cmd="' + item.cmd + '"' + value +
        ' title="' + item.title + '" aria-label="' + item.title + '">' + item.label + '</button>';
    }).join('');

    // Keep the caret/selection in the surface when a toolbar button is pressed.
    editor.toolbar.addEventListener('mousedown', (event) => {
      if (event.target.closest('button')) event.preventDefault();
    });

    editor.toolbar.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-cmd]');
      if (!button || button.disabled) return;
      const cmd = button.dataset.cmd;
      if (cmd === 'source') {
        if (editor.mode === 'visual') {
          sync(editor.key);
          editor.savedRange = null;
          editor.mode = 'source';
          applyMode(editor);
          editor.source.focus();
        } else {
          setMarkdown(editor.key, editor.source.value);
          editor.surface.focus();
        }
        return;
      }
      if (cmd === 'link' || cmd === 'image' || cmd === 'media') {
        saveRange(editor);
        openInsert(cmd, editor.key);
        return;
      }
      runCommand(editor, cmd, button.dataset.value);
    });
  }

  /* ---------------------------------------------------------
     Insert image / link dialog
     --------------------------------------------------------- */

  function showInsertError(message) {
    const host = $('#insertError');
    host.textContent = message || '';
    host.hidden = !message;
  }

  function inferMediaKind(url) {
    const probe = String(url || '').split(/[?#]/)[0];
    if (/\.(png|jpe?g|gif|webp|svg|avif|ico)$/i.test(probe)) return 'image';
    if (/\.(mp4|m4v|webm|ogv|mov)$/i.test(probe)) return 'video';
    if (/\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(probe)) return 'audio';
    return 'link';
  }

  function itemMediaKind(item) {
    const declared = String(item?.kind || '').toLowerCase();
    if (['image', 'video', 'audio'].includes(declared)) return declared;
    if (/^image\//i.test(item?.mime || '')) return 'image';
    if (/^video\//i.test(item?.mime || '')) return 'video';
    if (/^audio\//i.test(item?.mime || '')) return 'audio';
    return inferMediaKind(item?.path || item?.url || item?.publicPath);
  }

  function renderLibrary() {
    const host = $('#insertLibrary');
    const media = (hooks.getMedia && hooks.getMedia()) || [];
    const wanted = insertState?.kind || 'media';
    const items = media.filter((item) => wanted === 'media' || itemMediaKind(item) === wanted);

    if (!items.length) {
      host.innerHTML = '<p class="insert-empty">No matching files in your library yet. Add them in Media, or paste a URL below.</p>';
      return;
    }
    host.innerHTML = items.map((item) => {
      const url = item.publicPath || item.url ||
        ('/.netlify/functions/api?route=media%2Fserve&path=' + encodeURIComponent(item.path || ''));
      const kind = itemMediaKind(item);
      const label = item.title || item.name || item.path || item.publicPath || 'Media';
      const mark = kind === 'video' ? '▶' : kind === 'audio' ? '♫' : kind === 'image' ? '◇' : '↗';
      const preview = kind === 'image'
        ? '<img src="' + escapeHtml(url) + '" alt="" loading="lazy" />'
        : '<span class="insert-mark">' + mark + '</span><span class="insert-name">' + escapeHtml(label) + '</span>';
      return '<button type="button" class="insert-thumb' + (kind === 'image' ? '' : ' insert-file') +
        '" data-insert-url="' + escapeHtml(url) +
        '" data-insert-name="' + escapeHtml(label) + '" data-insert-kind="' + kind +
        '" title="' + escapeHtml(label) + '">' + preview + '</button>';
    }).join('');
  }

  function openInsert(kind, key) {
    if (typeof hooks.ensureMedia === 'function') Promise.resolve(hooks.ensureMedia()).catch(() => {});
    insertState = { kind, key };
    $('#insertTitle').textContent = kind === 'image' ? 'Insert image' : kind === 'media' ? 'Insert media or link' : 'Insert link';
    $('#insertNote').textContent = kind === 'image'
      ? 'Choose an uploaded image or paste an image URL.'
      : kind === 'media'
        ? 'Choose an uploaded image, video or audio file — or paste a media URL / project link.'
        : 'Paste a URL. Selected text becomes the link label.';
    $('#insertLibraryWrap').hidden = kind === 'link';
    $('#insertUrlLabel').textContent = kind === 'image' ? 'Image URL' : kind === 'media' ? 'Media or link URL' : 'Link URL';
    $('#insertTextLabel').textContent = kind === 'image' ? 'Alt text (optional)' : kind === 'media' ? 'Title / alt text (optional)' : 'Link text';
    $('#insertText').placeholder = kind === 'image' ? 'Describe the image' : kind === 'media' ? 'Video title or image description' : 'Link label';
    $('#insertUrl').value = '';
    $('#insertText').value = '';
    showInsertError('');
    if (kind !== 'link') renderLibrary();
    const modal = $('#insertModal');
    if (typeof hooks.openModal === 'function') hooks.openModal(modal, $('#insertUrl'));
    else { modal.hidden = false; $('#insertUrl').focus(); }
  }

  function closeInsert() {
    const modal = $('#insertModal');
    if (typeof hooks.closeModal === 'function') hooks.closeModal(modal);
    else modal.hidden = true;
    insertState = null;
    showInsertError('');
  }

  function applyInsert() {
    if (!insertState) return;
    const url = $('#insertUrl').value.trim();
    const text = $('#insertText').value.trim();
    if (!url) {
      showInsertError('Enter a URL or choose an image from your library.');
      return;
    }
    const href = safeUrl(url);
    if (!isValidLinkUrl(url, href)) {
      showInsertError('Use an http(s) URL, a mailto: link or a site-relative path.');
      return;
    }
    const key = insertState.key;
    const editor = editors[key];
    if (!editor) { closeInsert(); return; }

    const inferred = inferMediaKind(url);
    const kind = insertState.mediaKind || (inferred !== 'link' ? inferred :
      (insertState.kind === 'image' ? 'image' : 'link'));
    // The shared control dialog makes #appShell inert while open. Close it
    // before restoring the caret, otherwise the editor cannot be focused and
    // execCommand silently inserts nothing.
    closeInsert();
    restoreRange(editor);

    if (kind === 'video' || kind === 'audio') {
      document.execCommand('insertHTML', false,
        '<' + kind + ' controls preload="metadata" title="' + escapeHtml(text || kind) +
        '" src="' + escapeHtml(href) + '"></' + kind + '><p><br></p>');
    } else if (kind === 'image') {
      document.execCommand('insertHTML', false,
        '<img src="' + escapeHtml(href) + '" alt="' + escapeHtml(text) + '" />');
    } else {
      const selection = window.getSelection();
      const hasSelection = selection && !selection.isCollapsed && editor.surface.contains(selection.anchorNode);
      if (hasSelection) {
        document.execCommand('createLink', false, href);
      } else {
        document.execCommand('insertHTML', false,
          '<a href="' + escapeHtml(href) + '">' + escapeHtml(text || url) + '</a>');
      }
    }
    sync(key);
  }

  function bindInsertModal() {
    $('#insertApply').addEventListener('click', applyInsert);
    $('#insertCancel').addEventListener('click', closeInsert);
    $('#insertModal').addEventListener('mousedown', (event) => {
      if (event.target === event.currentTarget) closeInsert();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('#insertModal').hidden) {
        event.preventDefault();
        closeInsert();
      }
    });
    $('#insertLibrary').addEventListener('click', (event) => {
      const button = event.target.closest('[data-insert-url]');
      if (!button) return;
      $('#insertUrl').value = button.dataset.insertUrl || '';
      if (insertState) insertState.mediaKind = button.dataset.insertKind || inferMediaKind($('#insertUrl').value);
      if (!$('#insertText').value) {
        $('#insertText').value = (button.dataset.insertName || '').split('/').pop().replace(/\.[^.]+$/, '');
      }
      showInsertError('');
    });
    $('#insertUrl').addEventListener('input', () => {
      if (insertState) insertState.mediaKind = '';
    });
    $('#insertUrl').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); applyInsert(); }
    });
  }

  /* ---------------------------------------------------------
     Binding
     --------------------------------------------------------- */

  function bindEditor(key, root) {
    const editor = {
      key,
      root,
      toolbar: $('[data-editor-toolbar]', root),
      surface: $('[data-editor-surface]', root),
      source: $('textarea', root),
      mode: 'visual',
      savedRange: null
    };
    editors[key] = editor;
    buildToolbar(editor);

    editor.surface.addEventListener('input', () => sync(key));
    editor.source.addEventListener('input', () => {
      // Keep the visual surface ready for the moment the author switches back.
      editor.surface.innerHTML = markdownToHtml(editor.source.value);
    });
    editor.surface.addEventListener('blur', () => saveRange(editor));
    editor.surface.addEventListener('paste', (event) => {
      event.preventDefault();
      const text = ((event.clipboardData || window.clipboardData) || {}).getData
        ? (event.clipboardData || window.clipboardData).getData('text/plain')
        : '';
      document.execCommand('insertHTML', false, escapeHtml(text).replace(/\n/g, '<br>'));
      sync(key);
    });
    applyMode(editor);
  }

  function init(options) {
    if (options && typeof options === 'object') hooks = Object.assign({}, hooks, options);
    if (initialized) return;
    initialized = true;

    document.querySelectorAll('[data-editor]').forEach((root) => bindEditor(root.dataset.editor, root));
    bindInsertModal();
  }

  init();
  window.STEditor = { init, get: getMarkdown, set: setMarkdown, focus: (key) => editors[key] && editors[key].surface.focus() };
})();
