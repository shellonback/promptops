import { inject, Injectable, signal } from "@angular/core";
import { TranslateService } from "@ngx-translate/core";
import { PromptQueryService } from "./prompt-query.service";

export type HistoryProvider = "claude-code-cli" | "codex";

export interface HistoryPrompt {
  id: string;
  text: string;
  timestamp: number;
  project: string;
}

export interface PromptPick {
  prompt: HistoryPrompt;
  title: string;
  reason: string;
}

export interface PromptText {
  title: string;
  notes: string;
  body: string;
}

export interface ScanState {
  status: "running" | "translating" | "done" | "error";
  picks: PromptPick[];
  /** Texts in the chosen language, one per pick; missing = originals. */
  texts?: PromptText[];
  translationFailed?: boolean;
}

/** App language code, or "original" for no translation. */
export type PromptLanguage = string;

interface HistoryApi {
  listPromptHistory(params: { provider: string; offset: number; limit: number; query?: string }): Promise<{ prompts: HistoryPrompt[]; hasMore: boolean }>;
  estimatePromptScan(provider: string): Promise<{ prompts: number; tokens: number; translationTokens: number }>;
  scanPromptHistory(params: { provider: string; language: string }): Promise<PromptPick[]>;
  translatePrompts(params: { provider: string; items: PromptText[]; language: string }): Promise<PromptText[]>;
}

/** Providers whose local transcripts we can read. */
export const HISTORY_PROVIDERS: { value: HistoryProvider; name: string }[] = [
  { value: "claude-code-cli", name: "Claude Code" },
  { value: "codex", name: "Codex" },
];

const PROVIDER_KEY = "promptops.promptHistory.provider";
const LANGUAGE_KEY = "promptops.promptHistory.language";
/** History prompt → archive id: the translated text does not match. */
const SAVED_KEY = "promptops.promptHistory.saved";

export function titleFrom(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

function readSaved(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SAVED_KEY) || "{}") ?? {};
  } catch {
    return {};
  }
}

/** Root: a scan costs tokens, so it survives a page change. */
@Injectable({ providedIn: "root" })
export class PromptHistoryService {
  private readonly query = inject(PromptQueryService);
  private readonly translate = inject(TranslateService);

  readonly provider = signal<HistoryProvider>(
    localStorage.getItem(PROVIDER_KEY) === "codex" ? "codex" : "claude-code-cli"
  );
  readonly scans = signal<Partial<Record<HistoryProvider, ScanState>>>({});
  /** English by default: the language coding agents handle best. */
  readonly language = signal<PromptLanguage>(localStorage.getItem(LANGUAGE_KEY) || "en");
  /** Texts and ids already in the archive, to mark saved prompts. */
  private readonly savedBodies = signal<ReadonlySet<string>>(new Set());
  private readonly savedIds = signal<ReadonlySet<number>>(new Set());
  private readonly savedFrom = signal<Record<string, number>>(readSaved());

  private get api(): HistoryApi | null {
    const api = (window as unknown as { promptops?: Partial<HistoryApi> }).promptops;
    return api?.listPromptHistory ? (api as HistoryApi) : null;
  }

  get available(): boolean {
    return !!this.api;
  }

  setProvider(provider: HistoryProvider): void {
    this.provider.set(provider);
    localStorage.setItem(PROVIDER_KEY, provider);
  }

  setLanguage(language: PromptLanguage): void {
    this.language.set(language);
    localStorage.setItem(LANGUAGE_KEY, language);
    const scan = this.scans()[this.provider()];
    if (scan?.status === "done" && scan.picks.length) void this.translatePicks();
  }

  translateTexts(items: PromptText[], language: PromptLanguage): Promise<PromptText[]> {
    return this.api!.translatePrompts({ provider: this.provider(), items, language });
  }

  /** Translates the picks without scanning again. */
  async translatePicks(): Promise<void> {
    const provider = this.provider();
    const picks = this.scans()[provider]?.picks ?? [];
    const language = this.language();
    if (language === "original" || !picks.length) {
      this.setScan(provider, { status: "done", picks });
      return;
    }
    this.setScan(provider, { status: "translating", picks });
    try {
      const items = picks.map((p) => ({ title: p.title, notes: p.reason, body: p.prompt.text }));
      const texts = await this.api!.translatePrompts({ provider, items, language });
      this.setScan(provider, { status: "done", picks, texts });
    } catch (err) {
      console.error("[prompt-history] translation failed", err);
      this.setScan(provider, { status: "done", picks, translationFailed: true });
    }
  }

  list(offset: number, limit: number, query: string) {
    return this.api!.listPromptHistory({ provider: this.provider(), offset, limit, query });
  }

  estimate() {
    return this.api!.estimatePromptScan(this.provider());
  }

  async scan(): Promise<void> {
    const provider = this.provider();
    if (["running", "translating"].includes(this.scans()[provider]?.status ?? "")) return;
    this.setScan(provider, { status: "running", picks: [] });
    try {
      const picks = await this.api!.scanPromptHistory({
        provider,
        language: this.language() === "original" ? this.translate.currentLang || "en" : this.language(),
      });
      this.setScan(provider, { status: "done", picks });
      if (provider === this.provider()) await this.translatePicks();
    } catch (err) {
      console.error("[prompt-history] scan failed", err);
      this.setScan(provider, { status: "error", picks: [] });
    }
  }

  clearScan(): void {
    this.setScan(this.provider(), undefined);
  }

  async refreshSaved(): Promise<void> {
    const { prompts } = await this.query.getList({ page: 1, perPage: 200 } as never);
    this.savedBodies.set(new Set(prompts().map((p) => (p.body ?? "").trim())));
    this.savedIds.set(new Set(prompts().map((p) => p.id!)));
  }

  isSaved(prompt: HistoryPrompt): boolean {
    return this.savedBodies().has(prompt.text.trim()) || this.savedIds().has(this.savedFrom()[prompt.id]);
  }

  /**
   * Saves to the archive. Without `text` the prompt is translated now, into
   * the chosen language.
   */
  async save(prompt: HistoryPrompt, text?: PromptText): Promise<void> {
    if (this.isSaved(prompt)) return;
    let final = text ?? { title: titleFrom(prompt.text), notes: "", body: prompt.text };
    if (!text && this.language() !== "original") {
      [final] = await this.translateTexts([final], this.language());
    }
    const saved = await this.query.addEntity({
      title: final.title,
      body: final.body,
      notes: final.notes || null,
      provider_ids: [this.provider()],
      status: "published",
      visibility: "private",
    });
    this.savedBodies.update((s) => new Set(s).add(prompt.text.trim()));
    if (saved?.id) {
      this.savedIds.update((s) => new Set(s).add(saved.id));
      this.savedFrom.update((s) => ({ ...s, [prompt.id]: saved.id }));
      localStorage.setItem(SAVED_KEY, JSON.stringify(this.savedFrom()));
    }
  }

  private setScan(provider: HistoryProvider, state: ScanState | undefined): void {
    this.scans.update((s) => ({ ...s, [provider]: state }));
  }
}
