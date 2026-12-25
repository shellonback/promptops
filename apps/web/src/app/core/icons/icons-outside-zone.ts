/** The parts of <iconify-icon> used here. Private: every access is guarded. */
type IconElement = HTMLElement & {
  _observer: IntersectionObserver | null;
  _visible: boolean;
  _state?: { rendered?: boolean; icon?: { data?: { body?: string } | null } };
};
type Method = (this: IconElement, ...args: unknown[]) => void;

/**
 * Every <iconify-icon> schedules a timer and an IntersectionObserver of its own.
 * Created while Angular renders, they belong to its zone: each icon then costs
 * one change detection of the WHOLE app (measured: opening 8 folders of the
 * code editor ran 1,568 of them). Icons draw in their own shadow root and no
 * template depends on them, so their callbacks can run in the root zone.
 */
export function runIconsOutsideAngular(icon: CustomElementConstructor | undefined = customElements.get('iconify-icon')): void {
  const proto = icon?.prototype as Record<string, Method | undefined> | undefined;
  if (!proto) return;
  releaseStaticIcons(proto);
  const root = (globalThis as { Zone?: { root: { run<T>(fn: () => T): T } } }).Zone?.root;
  if (!root) return;
  for (const name of ['_queueCheck', 'startObserver']) {
    const original = proto[name];
    if (typeof original !== 'function') continue; // renamed by a library update: icons still work, only slower
    proto[name] = function () {
      return root.run(() => original.call(this));
    };
  }
}

/**
 * The observer of an icon stays on for good, to empty it while it is off
 * screen. That only pays for animated icons: for the others the browser
 * recomputes the position of every icon at every frame (measured in the app
 * while an agent writes: 22% of the work of the interface). A static icon is
 * let go as soon as it is drawn, whichever comes first, observer or drawing.
 */
function releaseStaticIcons(proto: Record<string, Method | undefined>): void {
  const { startObserver, _renderIcon } = proto;
  if (typeof startObserver !== 'function' || typeof _renderIcon !== 'function') return;
  proto['startObserver'] = function () {
    if (!isStatic(this)) startObserver.call(this);
  };
  proto['_renderIcon'] = function (...args) {
    _renderIcon.apply(this, args);
    if (!isStatic(this)) {
      // The icon became an animated one: the library ignores the call if already observed.
      if (this.isConnected) proto['startObserver']!.call(this);
      return;
    }
    this._observer?.disconnect();
    this._observer = null;
    this._visible = true;
  };
}

function isStatic(icon: IconElement): boolean {
  const body = icon._state?.rendered ? icon._state.icon?.data?.body : undefined;
  return !!body && !/<(animate|set)/i.test(body);
}
