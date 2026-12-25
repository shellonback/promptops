import { FramePainter } from './frame-painter';

function frame(color: string): string {
  const c = document.createElement('canvas');
  c.width = c.height = 8;
  const x = c.getContext('2d')!;
  x.fillStyle = color;
  x.fillRect(0, 0, 8, 8);
  return c.toDataURL('image/jpeg').split(',')[1];
}
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('FramePainter', () => {
  let live: Set<string>;
  beforeEach(() => {
    live = new Set();
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    spyOn(URL, 'createObjectURL').and.callFake((b: any) => { const u = create(b); live.add(u); return u; });
    spyOn(URL, 'revokeObjectURL').and.callFake((u: string) => { live.delete(u); revoke(u); });
  });

  it('keeps one frame alive, never uses data: and frees everything on clear', async () => {
    const p = new FramePainter(), img = new Image();
    p.attach(img);
    for (const c of ['red', 'green', 'blue', 'white']) { p.paint(frame(c)); await wait(); }
    expect(img.src.startsWith('blob:')).toBeTrue();
    expect(img.naturalWidth).toBe(8);
    expect(live.size).toBe(1);
    p.clear();
    expect(live.size).toBe(0);
  });

  it('drops the frames in between when they come faster than they load', async () => {
    const p = new FramePainter();
    p.attach(new Image());
    for (let i = 0; i < 50; i++) p.paint(frame('red'));
    await wait();
    expect((URL.createObjectURL as jasmine.Spy).calls.count()).toBe(2);
    expect(live.size).toBe(1);
  });

  it('shows the frame that came before the element, and again on a new element', async () => {
    const p = new FramePainter();
    p.paint(frame('red'));
    const a = new Image();
    p.attach(a);
    await wait();
    expect(a.naturalWidth).toBe(8);
    p.attach(null);
    const b = new Image();
    p.attach(b);
    await wait();
    expect(b.naturalWidth).toBe(8);
  });

  it('goes on after a broken frame', async () => {
    const p = new FramePainter(), img = new Image();
    p.attach(img);
    p.paint(btoa('not a jpeg'));
    await wait();
    p.paint(frame('red'));
    await wait();
    expect(img.naturalWidth).toBe(8);
    expect(live.size).toBe(1);
  });
});
