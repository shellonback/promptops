import { PANEL_CSP, PANEL_LIMITS, PanelRateLimiter, WRAPPER_CSP, buildPanelDocument, buildWrapperDocument, scriptSafeJson, validatePanelMessage } from './plugin-html-panel';

describe('HTML panel messages', () => {
  it('accepts the contract messages', () => {
    expect(validatePanelMessage({ type: 'promptops:ready' })).toEqual({ type: 'promptops:ready' });
    expect(validatePanelMessage({ type: 'promptops:event', id: 'lane.move', values: { lane: 'Shop', n: 2 } }))
      .toEqual({ type: 'promptops:event', id: 'lane.move', values: { lane: 'Shop', n: 2 } });
    expect(validatePanelMessage({ type: 'promptops:event', id: 'refresh' })).toEqual({ type: 'promptops:event', id: 'refresh', values: {} });
    expect(validatePanelMessage({ type: 'promptops:open-session', session: 's1' })).toEqual({ type: 'promptops:open-session', session: 's1' });
    expect(validatePanelMessage({ type: 'promptops:choose', session: 's1', questionId: 'q1', option: 'Postgres', extra: 'x' }))
      .toEqual({ type: 'promptops:choose', session: 's1', questionId: 'q1', option: 'Postgres' });
  });

  it('rejects anything else', () => {
    const bad: unknown[] = [
      null, 'promptops:ready', [], { type: 'promptops:model' }, { type: 'promptops:send', text: 'rm -rf /' },
      { type: 'promptops:event', id: '', values: {} }, { type: 'promptops:event', id: 'x'.repeat(61), values: {} },
      { type: 'promptops:event', id: 'a', values: [1, 2] }, { type: 'promptops:event', id: 'a', values: 'str' },
      { type: 'promptops:event', id: 'a', values: { big: 'x'.repeat(PANEL_LIMITS.eventValuesBytes) } },
      { type: 'promptops:event', id: 'a', values: new Date() },
      { type: 'promptops:open-session', session: 5 }, { type: 'promptops:open-session', session: 'x'.repeat(201) },
      { type: 'promptops:choose', session: 's1', questionId: 'q1' }, { type: 'promptops:choose', session: 's1', questionId: 'q1', option: 'x'.repeat(301) },
    ];
    for (const b of bad) expect(validatePanelMessage(b)).withContext(JSON.stringify(b)?.slice(0, 80) ?? String(b)).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(validatePanelMessage({ type: 'promptops:event', id: 'a', values: cyclic })).toBeNull();
  });

  it('passes the plugin a plain JSON copy of the values', () => {
    const values = { when: undefined, nested: { a: 1 } };
    const msg = validatePanelMessage({ type: 'promptops:event', id: 'a', values });
    expect(msg && msg.type === 'promptops:event' && msg.values).toEqual({ nested: { a: 1 } });
    expect(msg && msg.type === 'promptops:event' && msg.values['nested']).not.toBe(values.nested);
  });

  it('rate limits to 20 messages a second', () => {
    const rl = new PanelRateLimiter();
    let ok = 0;
    for (let i = 0; i < 50; i++) if (rl.allow(1000 + i)) ok++;
    expect(ok).toBe(20);
    expect(rl.allow(2001)).toBeTrue();
  });
});

describe('HTML panel documents', () => {
  it('puts our CSP before the plugin HTML and drops its doctype', () => {
    const doc = buildPanelDocument('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>hi</body></html>');
    expect(doc.startsWith(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">`)).toBeTrue();
    expect(doc.match(/<!doctype/gi)?.length).toBe(1);
    expect(PANEL_CSP).toContain("default-src 'none'");
    expect(PANEL_CSP).toContain('img-src data:');
  });

  it('embeds the panel in the wrapper script so nothing can close the tag', () => {
    const evil = '</script><script>alert(1)</script><!--    ';
    const wrapper = buildWrapperDocument(buildPanelDocument(evil), 'Name </script>');
    expect(wrapper).toContain(`content="${WRAPPER_CSP}"`);
    expect(WRAPPER_CSP).toContain("frame-src 'none'");
    // A single script tag, closed only at the end.
    expect(wrapper.match(/<script/gi)?.length).toBe(1);
    expect(wrapper.match(/<\/script/gi)?.length).toBe(1);
    expect(wrapper.endsWith('</script>')).toBeTrue();
    expect(wrapper).not.toContain(' ');
    expect(JSON.parse(scriptSafeJson(evil))).toBe(evil);
  });
});
