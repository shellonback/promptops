import { Directive, ElementRef, NgZone, OnDestroy, effect, inject, input, output } from '@angular/core';

/** Emits every time the element scrolls into view. `appInView` is a key: when it changes, it is checked again. */
@Directive({ selector: '[appInView]', standalone: true })
export class InViewDirective implements OnDestroy {
  readonly appInView = input.required<string>();
  readonly inView = output<void>();
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly observer = inject(NgZone).runOutsideAngular(
    () => new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) this.inView.emit(); }),
  );

  constructor() {
    effect(() => {
      this.appInView();
      this.observer.unobserve(this.el);
      this.observer.observe(this.el);
    });
  }

  ngOnDestroy(): void { this.observer.disconnect(); }
}
