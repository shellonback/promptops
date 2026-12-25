/** What the desktop app reads from an agent when its turn ends (`token_slayer_read`). */
export interface SlayerReading {
  footer: string;
  inputEmpty: boolean | null;
  contextTokens: number | null;
  /** null = window not known for sure: only the CLI's own numbers count. */
  contextWindow: number | null;
}

export interface SlayerVerdict {
  /** Share of the context in use, 0-100; null when nobody reports it. */
  pct: number | null;
  /** Command worth running now. `/clear` drops the conversation, so it is never sent on its own. */
  command: '/compact' | '/clear' | null;
  /** The command may be sent without asking. */
  auto: boolean;
}

export const SLAYER_PROVIDERS: readonly string[] = ['claude-code-cli', 'codex'];
export const SLAYER_THRESHOLDS = [50, 60, 70, 80, 90] as const;
export const SLAYER_DEFAULT_THRESHOLD = 70;
/** A tip read on screen needs at least this much measured context to act alone: the text could be a quote. */
const TIP_MIN_PCT = 40;

export function judge(reading: SlayerReading, threshold: number): SlayerVerdict {
  const pct = contextPct(reading);
  const compactTip = /run \/compact\b|\/compact to (compact|free|continue)|context low/i.test(reading.footer);
  const clearTip = /\/clear to save\b/i.test(reading.footer);
  const full = pct !== null && pct >= threshold;
  const command = full || compactTip ? '/compact' : clearTip ? '/clear' : null;
  return {
    pct,
    command,
    auto: command === '/compact' && reading.inputEmpty === true && pct !== null && (full || pct >= TIP_MIN_PCT),
  };
}

/** The number printed by the CLI wins over the one computed from its log. */
function contextPct({ footer, contextTokens, contextWindow }: SlayerReading): number | null {
  const used = /(\d{1,3})% context used/i.exec(footer);
  if (used) return clamp(Number(used[1]));
  const left = /(\d{1,3})% context left/i.exec(footer);
  if (left) return clamp(100 - Number(left[1]));
  return contextTokens && contextWindow ? clamp((contextTokens / contextWindow) * 100) : null;
}

/** What the person switches on: a workspace, or the session itself when it has none. */
export function guardKey(s: { id: string; dbId?: string | null; workspaceId?: string | null; workspace?: { path: string } }): string {
  return s.workspaceId ?? s.workspace?.path ?? s.dbId ?? s.id;
}

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
