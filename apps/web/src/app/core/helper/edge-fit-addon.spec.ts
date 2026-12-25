import { Terminal } from '@xterm/xterm';
import { EdgeFitAddon } from './edge-fit-addon';

describe('EdgeFitAddon', () => {
  it('fills the width leaving less than one column, split between the two sides', () => {
    const host = document.createElement('div');
    host.style.cssText = 'width:503px;height:300px';
    document.body.appendChild(host);
    const term = new Terminal({ fontSize: 12 });
    const fit = new EdgeFitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    const cell = (term as any)._core._renderService.dimensions.css.cell.width;
    const spare = 503 - term.cols * cell;
    expect(spare).toBeGreaterThanOrEqual(0);
    expect(spare).toBeLessThan(cell);
    expect(parseFloat(term.element!.style.paddingLeft)).toBe(Math.floor(spare / 2));
    const cols = term.cols;
    fit.fit();
    expect(term.cols).toBe(cols);
    term.dispose();
    host.remove();
  });
});
