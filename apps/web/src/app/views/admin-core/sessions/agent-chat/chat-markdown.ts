/**
 * Markdown → HTML for assistant prose in the chat view.
 *
 * The input is HTML-escaped FIRST, so the output only ever contains the tags
 * generated here. It is meant to run on text that is still streaming: an
 * unclosed code fence renders as an open code block instead of leaking raw
 * backticks, and a half-typed `**bold` simply stays literal until it closes.
 */
function escapeHtml(src: string): string {
  return src.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Labels of the generated controls (the caller translates them). */
export interface ChatMarkdownLabels {
  copy?: string;
}

/** External link: the desktop shell opens `target="_blank"` anchors in the system browser. */
function anchor(url: string, label: string): string {
  return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function inline(src: string): string {
  // Code spans and links are parked first, so emphasis never rewrites a URL or a snippet.
  const parked: string[] = [];
  const park = (html: string) => {
    parked.push(html);
    return `\u0001${parked.length - 1}\u0001`;
  };
  let s = src.replace(/`([^`\n]+)`/g, (_m, code: string) => park(`<code>${code}</code>`));
  // Only http(s): the input is already HTML-escaped, so the URL cannot close the attribute.
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => park(anchor(url, label)));
  s = s.replace(/https?:\/\/[^\s<\u0001]+/g, (raw: string) => {
    // Punctuation (or an escaped quote/bracket) that closes the sentence is not part of the URL.
    const tail = /(?:[.,;:!?)\]]|&quot;|&gt;|&lt;)+$/.exec(raw)?.[0] ?? '';
    const url = tail ? raw.slice(0, -tail.length) : raw;
    return url.length > 8 ? park(anchor(url, url)) + tail : raw;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[\s(])_([^_\s][^_\n]*)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => parked[+i]);
}

export function renderChatMarkdown(src: string, labels: ChatMarkdownLabels = {}): string {
  const lines = escapeHtml(src).split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null;
  let fence: { lang: string; lines: string[] } | null = null;
  let table: string[] = [];
  let quote: string[] = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join('\n'))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  const flushTable = () => {
    if (!table.length) return;
    const rows = table;
    table = [];
    // A table needs its `|---|` separator; until it arrives (streaming) the rows stay plain text.
    if (rows.length < 2 || !/^\s*\|?[\s:|-]+\|?\s*$/.test(rows[1]) || !rows[1].includes('-')) {
      out.push(`<p>${inline(rows.join('\n'))}</p>`);
      return;
    }
    const head = cells(rows[0]).map((c) => `<th>${c}</th>`).join('');
    const body = rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
    out.push(`<div class="md-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`);
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote><p>${inline(quote.join('\n'))}</p></blockquote>`);
    quote = [];
  };
  const flushFence = () => {
    if (!fence) return;
    // Header of the block: language on the left, copy control on the right.
    // A span, not a button: the HTML sanitizer drops form controls.
    const copy = `<span class="md-copy" role="button" tabindex="0">${escapeHtml(labels.copy ?? 'Copy')}</span>`;
    out.push(`<pre><span class="md-pre-head"><span class="md-lang">${fence.lang}</span>${copy}</span><code>${fence.lines.join('\n')}</code></pre>`);
    fence = null;
  };

  for (const line of lines) {
    const fenceMark = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      if (fenceMark) flushFence();
      else fence.lines.push(line);
      continue;
    }
    if (fenceMark) {
      flushPara();
      flushList();
      flushTable();
      flushQuote();
      fence = { lang: fenceMark[1], lines: [] };
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      flushList();
      flushQuote();
      table.push(line);
      continue;
    }
    flushTable();
    // `>` arrives escaped.
    const quoted = /^\s*&gt;\s?(.*)$/.exec(line);
    if (quoted) {
      flushPara();
      flushList();
      quote.push(quoted[1]);
      continue;
    }
    flushQuote();
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara();
      flushList();
      out.push('<hr>');
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      out.push(`<h${heading[1].length + 2}>${inline(heading[2])}</h${heading[1].length + 2}>`);
    } else if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)![1]);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  flushTable();
  flushQuote();
  flushFence(); // still streaming inside a fence
  return out.join('');
}
