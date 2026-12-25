import 'iconify-icon';
import { NgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { runIconsOutsideAngular } from './icons-outside-zone';

describe('runIconsOutsideAngular', () => {
  const Icon = customElements.get('iconify-icon')!;
  const proto = Icon.prototype as Record<string, unknown>;
  const names = ['_queueCheck', 'startObserver', '_renderIcon'];
  const originals = names.map((n) => proto[n]);
  let host: HTMLElement;

  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); });
  afterEach(() => { host.remove(); names.forEach((n, i) => (proto[n] = originals[i])); });

  /** Change detections Angular would run for 20 icons created while it renders. */
  const passes = async () => {
    const zone = new NgZone({ enableLongStackTrace: false });
    let count = 0;
    zone.onMicrotaskEmpty.subscribe(() => count++);
    zone.run(() => {
      for (let i = 0; i < 20; i++) {
        const el = document.createElement('iconify-icon');
        el.setAttribute('icon', JSON.stringify({ body: '<path d="M0 0h16v16H0z"/>', width: 16, height: 16 }));
        host.appendChild(el);
      }
    });
    await new Promise((r) => setTimeout(r, 150));
    return count;
  };

  it('still finds the methods it wraps in the installed library', () => {
    TestBed.inject(NgZone);
    for (const original of originals) expect(typeof original).toBe('function');
  });

  it('draws the icons without a change detection for each one', async () => {
    expect(await passes()).toBeGreaterThan(20);
    host.replaceChildren();
    runIconsOutsideAngular();
    expect(await passes()).toBe(1);
    expect(host.querySelectorAll('iconify-icon').length).toBe(20);
    host.querySelectorAll('iconify-icon').forEach((el) => expect(el.shadowRoot!.querySelector('svg')).not.toBeNull());
  });

  /** One icon far below the visible area; `late`: its drawing comes after the first answer of the observer. */
  const offScreen = async (body: string, late = false) => {
    runIconsOutsideAngular();
    host.style.cssText = 'position:absolute;top:20000px;left:0';
    const el = document.createElement('iconify-icon');
    const icon = (content: string) => el.setAttribute('icon', JSON.stringify({ body: content, width: 16, height: 16 }));
    if (!late) icon(body);
    host.appendChild(el);
    if (late) {
      await new Promise((r) => setTimeout(r, 150));
      icon(body);
    }
    await new Promise((r) => setTimeout(r, 200));
    return {
      el, icon,
      observed: () => !!(el as unknown as { _observer: unknown })._observer,
      drawn: () => !!el.shadowRoot!.querySelector('svg'),
    };
  };
  const STATIC = '<path d="M0 0h16v16H0z"/>';
  const ANIMATED = '<circle r="4"><animate attributeName="r" dur="1s" values="1;4" repeatCount="indefinite"/></circle>';

  for (const late of [false, true]) {
    it(`stops watching a static icon and keeps it drawn${late ? ' (drawn after the observer answered)' : ''}`, async () => {
      const { el, icon, observed, drawn } = await offScreen(STATIC, late);
      expect(observed()).toBeFalse();
      expect(drawn()).toBeTrue();
      icon('<circle r="4"/>');
      await new Promise((r) => setTimeout(r, 50));
      expect(el.shadowRoot!.querySelector('circle')).not.toBeNull();
      el.remove();
      host.appendChild(el);
      await new Promise((r) => setTimeout(r, 200));
      expect(observed()).toBeFalse();
      expect(drawn()).toBeTrue();
    });
  }

  it('keeps emptying animated icons while they are off screen, also when a static one becomes animated', async () => {
    const { icon, observed, drawn } = await offScreen(ANIMATED);
    expect(observed()).toBeTrue();
    expect(drawn()).toBeFalse();
    icon(STATIC);
    await new Promise((r) => setTimeout(r, 200));
    expect(observed()).toBeFalse();
    expect(drawn()).toBeTrue();
    icon(ANIMATED);
    await new Promise((r) => setTimeout(r, 200));
    expect(observed()).toBeTrue();
    expect(drawn()).toBeFalse();
  });
});
