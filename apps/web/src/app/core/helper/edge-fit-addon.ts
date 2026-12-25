import type { Terminal } from '@xterm/xterm';
import { FitAddon, type ITerminalDimensions } from '@xterm/addon-fit';

/**
 * FitAddon that uses the full width of the pane. The original reserves 14px for
 * the scrollbar, which in xterm 6 overlays the text: an empty strip was left on
 * the right. Pixels that do not make up a column are split between the sides.
 */
export class EdgeFitAddon extends FitAddon {
  private term: Terminal | null = null;

  override activate(terminal: Terminal): void {
    this.term = terminal;
    super.activate(terminal);
  }

  override proposeDimensions(): ITerminalDimensions | undefined {
    const dims = super.proposeDimensions();
    const el = this.term?.element;
    const cell: number = (this.term as any)?._core?._renderService?.dimensions?.css?.cell?.width ?? 0;
    if (!dims || !el?.parentElement || !cell) return dims;
    const width = parseFloat(getComputedStyle(el.parentElement).width);
    if (!(width > 0)) return dims;
    const cols = Math.max(2, Math.floor(width / cell));
    el.style.paddingLeft = `${Math.max(0, Math.floor((width - cols * cell) / 2))}px`;
    return { cols, rows: dims.rows };
  }
}
