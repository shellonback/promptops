import { Injectable, inject, signal } from '@angular/core';
import { AssetInfo, SessionAssetsService } from './session-assets.service';

const MAX_SIDE = 320;
const MAX_CACHED = 300;
const PARALLEL = 2;

export function base64ToBlob(base64: string, type: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Thumbnail with a longest side of MAX_SIDE. Images that are already small stay as they are. */
async function shrink(blob: Blob): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
    const scale = MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight);
    if (!(scale < 1)) return blob;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    canvas.width = canvas.height = 0;
    return out ?? blob;
  } finally {
    img.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

/**
 * Asset thumbnails, shared between sessions.
 *
 * The panel used to hold ALL the full images as `data:` URLs and read them again
 * on every session switch and every paste, even when closed. Here every image is
 * read once, when it becomes visible, and only its thumbnail is kept.
 */
@Injectable({ providedIn: 'root' })
export class AssetThumbnailsService {
  private readonly assets = inject(SessionAssetsService);
  /** Key → `blob:` URL; the Map order is the order of use (the first one goes first). */
  private readonly urls = signal<ReadonlyMap<string, string>>(new Map());
  private readonly busy = new Set<string>();
  private readonly failed = new Set<string>();
  private queue: { key: string; cwd: string; name: string }[] = [];
  private running = 0;

  /** Date and size are in the key: an overwritten file gets a new thumbnail. */
  key(cwd: string, a: AssetInfo): string {
    return `${cwd}\n${a.name}\n${a.modifiedAt}\n${a.size}`;
  }

  url(cwd: string, a: AssetInfo): string | null {
    return this.urls().get(this.key(cwd, a)) ?? null;
  }

  request(cwd: string, a: AssetInfo): void {
    const key = this.key(cwd, a);
    if (!a.isImage || this.busy.has(key) || this.failed.has(key) || this.urls().has(key)) return;
    this.busy.add(key);
    this.queue.push({ key, cwd, name: a.name });
    this.pump();
  }

  /** Session changed: reads of other workspaces that have not started are no longer needed. */
  keepOnly(cwd: string): void {
    this.queue = this.queue.filter((q) => {
      if (q.cwd === cwd) return true;
      this.busy.delete(q.key);
      return false;
    });
  }

  private pump(): void {
    while (this.running < PARALLEL && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      void this.load(job).finally(() => {
        this.running--;
        this.busy.delete(job.key);
        this.pump();
      });
    }
  }

  private async load({ key, cwd, name }: { key: string; cwd: string; name: string }): Promise<void> {
    try {
      const { data, mimeType } = await this.assets.readAssetBase64(cwd, name);
      const url = URL.createObjectURL(await shrink(base64ToBlob(data, mimeType)));
      const next = new Map(this.urls());
      next.set(key, url);
      while (next.size > MAX_CACHED) {
        const [oldest, old] = next.entries().next().value!;
        next.delete(oldest);
        URL.revokeObjectURL(old);
      }
      this.urls.set(next);
    } catch {
      this.failed.add(key); // unreadable file: the icon stays, without retrying on every scroll
    }
  }
}
