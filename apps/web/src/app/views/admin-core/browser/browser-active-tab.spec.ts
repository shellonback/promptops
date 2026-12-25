import { BrowserAgentService, ChromeTarget } from './browser.service';

describe('BrowserAgentService active tab', () => {
  const tab = (id: string): ChromeTarget => ({ id, title: id, url: '', type: 'page' });
  const [a, b, c] = ['a', 'b', 'c'].map(tab);
  beforeEach(() => localStorage.removeItem('po.browser.activeTabs'));
  afterEach(() => localStorage.removeItem('po.browser.activeTabs'));

  it('keeps each session on its own tab, also after a restart', () => {
    const svc = new BrowserAgentService();
    svc.rememberTab('s1', 'b', [a, b]);
    svc.rememberTab('s2', 'c', [c]);
    expect(svc.tabToShow('s1', [a, b])?.id).toBe('b');
    expect(svc.tabToShow('s2', [c])?.id).toBe('c');
    expect(new BrowserAgentService().tabToShow('s1', [a, b])?.id).toBe('b');
  });

  it('follows a tab just opened and falls back when the tab is gone', () => {
    const svc = new BrowserAgentService();
    svc.rememberTab('s1', 'b', [a, b]);
    expect(svc.tabToShow('s1', [a, c, b])?.id).toBe('c');
    expect(svc.tabToShow('s1', [a])?.id).toBe('a');
  });

  it('Browser page follows the tab the agent brings on top', () => {
    const svc = new BrowserAgentService();
    svc.rememberTab(null, 'b', [a, b]);
    expect(svc.tabToShow(null, [a, b])?.id).toBe('b');
    expect(svc.tabToShow(null, [b, a])?.id).toBe('b');
    expect(svc.tabToShow(null, [a, b])?.id).toBe('a');
  });
});
