import { renderChatMarkdown } from './chat-markdown';

describe('renderChatMarkdown', () => {
  it('escapes HTML before anything else', () => {
    const html = renderChatMarkdown('<img src=x onerror=alert(1)> **ok**');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('<strong>ok</strong>');
  });

  it('renders paragraphs, lists, headings and inline code', () => {
    const html = renderChatMarkdown('# Title\n\nText with `code`.\n\n- one\n- two\n\n1. first\n2. second');
    expect(html).toContain('<h3>Title</h3>');
    expect(html).toContain('<p>Text with <code>code</code>.</p>');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<ol><li>first</li><li>second</li></ol>');
  });

  it('keeps code fences verbatim', () => {
    const html = renderChatMarkdown('```ts\nconst a = **b**;\n```');
    expect(html).toBe('<pre><span class="md-pre-head"><span class="md-lang">ts</span><span class="md-copy" role="button" tabindex="0">Copy</span></span><code>const a = **b**;</code></pre>');
    expect(renderChatMarkdown('```\nx\n```', { copy: 'Copy code' })).toContain('>Copy code</span>');
  });

  it('shows a fence that is still streaming as an open code block', () => {
    const html = renderChatMarkdown('Here:\n```bash\nnpm run bu');
    expect(html).toContain('<span class="md-lang">bash</span>');
    expect(html).toContain('<code>npm run bu</code></pre>');
    expect(html).not.toContain('```');
  });

  it('leaves half-typed emphasis literal', () => {
    expect(renderChatMarkdown('this is **bol')).toBe('<p>this is **bol</p>');
  });

  it('opens http links outside the app and nothing else', () => {
    const html = renderChatMarkdown('[doc](https://example.com/a_b_c) and [x](javascript:alert(1))');
    expect(html).toContain('<a href="https://example.com/a_b_c" target="_blank" rel="noopener noreferrer">doc</a>');
    expect(html).not.toContain('javascript:alert(1)"');
    expect(html.match(/<a /g)?.length).toBe(1);
  });

  it('links bare URLs without swallowing the sentence punctuation', () => {
    const html = renderChatMarkdown('See https://example.com/a?b=1&c=2. Then (https://x.dev/y).');
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1&amp;c=2</a>.');
    expect(html).toContain('(<a href="https://x.dev/y" target="_blank" rel="noopener noreferrer">https://x.dev/y</a>).');
  });

  it('keeps URLs inside code literal and cannot break out of the href', () => {
    expect(renderChatMarkdown('`https://example.com`')).toBe('<p><code>https://example.com</code></p>');
    const html = renderChatMarkdown('https://example.com/"onmouseover="x');
    expect(html).not.toContain('"onmouseover');
  });

  it('renders quotes, rules and strikethrough', () => {
    const html = renderChatMarkdown('> note **well**\n> second\n\n---\n\n~~old~~');
    expect(html).toContain('<blockquote><p>note <strong>well</strong>\nsecond</p></blockquote>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<del>old</del>');
  });

  it('renders a table once its separator row is there', () => {
    expect(renderChatMarkdown('| Field | Meaning |\n| status | `FROZEN` |')).not.toContain('<table');
    const html = renderChatMarkdown('| Field | Meaning |\n|---|---|\n| status | `FROZEN` |\n\nAfter.');
    expect(html).toContain('<thead><tr><th>Field</th><th>Meaning</th></tr></thead>');
    expect(html).toContain('<tr><td>status</td><td><code>FROZEN</code></td></tr>');
    expect(html).toContain('<p>After.</p>');
  });
});
