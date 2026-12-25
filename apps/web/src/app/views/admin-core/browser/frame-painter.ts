/** Past this time an image that neither loaded nor failed is considered lost. */
const STUCK_MS = 1000;

function jpegBlob(base64: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

/**
 * Draws the mirror frames on an `<img>`.
 *
 * NEVER with a `data:` URL: WebKit keeps in memory every `data:` URL assigned to
 * an image, and with the Browser tab open the webview reached 7.4 GB in three
 * hours, slowing the whole app down. Here every frame is a `blob:` released as
 * soon as the next one is on screen.
 *
 * It writes to the element directly, without going through Angular: a frame must
 * not recheck the interface. When frames arrive faster than they can be decoded,
 * only the latest one is kept.
 */
export class FramePainter {
  private img: HTMLImageElement | null = null;
  private shown: string | null = null;
  private loading: string | null = null;
  private loadingSince = 0;
  private next: string | null = null;

  /** The template creates and removes the element: this follows the current one. */
  attach(img: HTMLImageElement | null): void {
    if (img === this.img) return;
    this.detach();
    this.img = img;
    if (!img) return;
    img.onload = () => this.settle();
    img.onerror = () => this.settle();
    // Last known frame: a still page does not send any other.
    const url = this.loading ?? this.shown;
    if (url) img.src = url;
    else this.flush();
  }

  paint(base64: string): void {
    this.next = base64;
    if (this.loading && performance.now() - this.loadingSince > STUCK_MS) this.settle();
    else if (!this.loading) this.flush();
  }

  /** Mirror stopped: no frame stays in memory. */
  clear(): void {
    this.next = null;
    for (const url of [this.shown, this.loading]) if (url) URL.revokeObjectURL(url);
    this.shown = this.loading = null;
    this.img?.removeAttribute('src');
  }

  private settle(): void {
    if (this.loading) {
      if (this.shown) URL.revokeObjectURL(this.shown);
      this.shown = this.loading;
      this.loading = null;
    }
    this.flush();
  }

  private flush(): void {
    if (!this.img || this.next === null) return;
    const base64 = this.next;
    this.next = null;
    this.loading = URL.createObjectURL(jpegBlob(base64));
    this.loadingSince = performance.now();
    this.img.src = this.loading;
  }

  private detach(): void {
    if (this.img) this.img.onload = this.img.onerror = null;
  }
}
