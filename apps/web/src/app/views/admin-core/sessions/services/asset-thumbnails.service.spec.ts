import { TestBed } from '@angular/core/testing';
import { AssetThumbnailsService } from './asset-thumbnails.service';
import { AssetInfo, SessionAssetsService } from './session-assets.service';

const asset = (name: string, modifiedAt = '1'): AssetInfo =>
  ({ name, relativePath: name, size: 1, mimeType: 'image/png', isImage: true, createdAt: '1', modifiedAt });
function png(w: number, h: number): string {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c.toDataURL('image/png').split(',')[1];
}
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe('AssetThumbnailsService', () => {
  let read: jasmine.Spy;
  let svc: AssetThumbnailsService;
  beforeEach(() => {
    read = jasmine.createSpy('read').and.callFake(async () => ({ data: png(1600, 800), mimeType: 'image/png' }));
    TestBed.configureTestingModule({ providers: [{ provide: SessionAssetsService, useValue: { readAssetBase64: read } }] });
    svc = TestBed.inject(AssetThumbnailsService);
  });

  it('keeps a small blob thumbnail and reads each image once', async () => {
    svc.request('/w', asset('a.png'));
    svc.request('/w', asset('a.png'));
    await wait();
    svc.request('/w', asset('a.png'));
    expect(read).toHaveBeenCalledTimes(1);
    const url = svc.url('/w', asset('a.png'))!;
    expect(url.startsWith('blob:')).toBeTrue();
    const img = new Image();
    img.src = url;
    await img.decode();
    expect([img.naturalWidth, img.naturalHeight]).toEqual([320, 160]);
  });

  it('makes a new thumbnail for an overwritten file and keeps workspaces apart', async () => {
    svc.request('/w', asset('a.png'));
    await wait();
    expect(svc.url('/w', asset('a.png', '2'))).toBeNull();
    expect(svc.url('/x', asset('a.png'))).toBeNull();
    svc.request('/w', asset('a.png', '2'));
    await wait();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('drops the queued reads of the session left behind', async () => {
    for (let i = 0; i < 10; i++) svc.request('/w', asset(i + '.png'));
    svc.keepOnly('/x');
    await wait();
    expect(read).toHaveBeenCalledTimes(2);
    svc.request('/w', asset('9.png'));
    await wait();
    expect(svc.url('/w', asset('9.png'))).toBeTruthy();
  });

  it('does not retry an unreadable file', async () => {
    read.and.rejectWith(new Error('no'));
    svc.request('/w', asset('a.png'));
    await wait();
    svc.request('/w', asset('a.png'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(svc.url('/w', asset('a.png'))).toBeNull();
  });
});
