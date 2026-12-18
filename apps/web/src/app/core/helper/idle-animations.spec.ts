import { installIdleAnimationPause } from './idle-animations';

describe('idle-animations', () => {
  const root = document.documentElement;
  beforeEach(() => { jasmine.clock().install(); jasmine.clock().mockDate(new Date(2026, 11, 17)); });
  afterEach(() => jasmine.clock().uninstall());

  it('pauses after the idle time and resumes on user input', () => {
    const remove = installIdleAnimationPause(undefined, 60_000);
    expect(root.classList.contains('po-anim-idle')).toBeFalse();
    jasmine.clock().tick(91_000);
    expect(root.classList.contains('po-anim-idle')).toBeTrue();
    window.dispatchEvent(new Event('pointermove'));
    expect(root.classList.contains('po-anim-idle')).toBeFalse();
    remove();
  });

  it('stays active while the user keeps interacting', () => {
    const remove = installIdleAnimationPause(undefined, 60_000);
    for (let i = 0; i < 6; i++) {
      jasmine.clock().tick(30_000);
      window.dispatchEvent(new Event('keydown'));
    }
    expect(root.classList.contains('po-anim-idle')).toBeFalse();
    remove();
  });

  it('pauses at once when the window is hidden', () => {
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      const remove = installIdleAnimationPause(undefined, 60_000);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(root.classList.contains('po-anim-idle')).toBeTrue();
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(root.classList.contains('po-anim-idle')).toBeFalse();
      remove();
    } finally {
      delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });
});
