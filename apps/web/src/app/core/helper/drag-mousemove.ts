import { DestroyRef, NgZone, inject } from '@angular/core';

/**
 * `mousemove` on the document for drags. With @HostListener every mouse move
 * rechecked the whole interface even when nothing was being dragged: here
 * Angular wakes up only while `active()` is true.
 * Call it in a constructor or a field initializer.
 */
export function onDragMouseMove(active: () => boolean, move: (e: MouseEvent) => void): void {
  const zone = inject(NgZone);
  const listener = (e: MouseEvent): void => { if (active()) zone.run(() => move(e)); };
  zone.runOutsideAngular(() => document.addEventListener('mousemove', listener));
  inject(DestroyRef).onDestroy(() => document.removeEventListener('mousemove', listener));
}
