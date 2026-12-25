import { ChangeDetectionStrategy, Component, computed, inject, OnDestroy, OnInit, output, signal } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { TranslateModule, TranslateService } from "@ngx-translate/core";
import { SwalService } from "@core/services/swal.service";
import { AVAILABLE_LANGUAGES } from "@components/language-picker-modal/language-picker-modal.component";
import { PROVIDER_LOGOS } from "../../sessions/services/spawn-providers.const";
import {
  HISTORY_PROVIDERS,
  HistoryPrompt,
  HistoryProvider,
  PromptHistoryService,
} from "../services/prompt-history.service";

const PAGE_SIZE = 50;

@Component({
  selector: "app-prompt-history",
  standalone: true,
  imports: [FormsModule, TranslateModule],
  templateUrl: "./prompt-history.component.html",
  styleUrl: "../prompt-archive.scss",
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class PromptHistoryComponent implements OnInit, OnDestroy {
  /** Scan picks saved: the parent switches to the archive. */
  readonly picksSaved = output<void>();

  protected readonly history = inject(PromptHistoryService);
  private readonly swal = inject(SwalService);
  private readonly translate = inject(TranslateService);

  protected readonly providers = HISTORY_PROVIDERS;
  protected readonly logos = PROVIDER_LOGOS;
  protected readonly languages = AVAILABLE_LANGUAGES;
  protected readonly providerName = computed(
    () => HISTORY_PROVIDERS.find((p) => p.value === this.history.provider())!.name
  );
  protected readonly scan = computed(() => this.history.scans()[this.history.provider()]);

  protected readonly prompts = signal<HistoryPrompt[]>([]);
  protected readonly hasMore = signal(false);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly estimate = signal<{ prompts: number; tokens: number; translationTokens: number } | null>(null);
  protected readonly scanTokens = computed(() => {
    const e = this.estimate();
    return e ? e.tokens + (this.history.language() === "original" ? 0 : e.translationTokens) : 0;
  });
  protected readonly busy = computed(() => ["running", "translating"].includes(this.scan()?.status ?? ""));
  protected readonly expanded = signal<string | null>(null);
  protected readonly excluded = signal<ReadonlySet<string>>(new Set());
  protected readonly saving = signal(false);
  protected readonly savingId = signal<string | null>(null);
  /** Picks with the text that will be saved. */
  protected readonly picks = computed(() => {
    const scan = this.scan();
    return (scan?.picks ?? []).map((p, i) => ({
      prompt: p.prompt,
      text: scan?.texts?.[i] ?? { title: p.title, notes: p.reason, body: p.prompt.text },
    }));
  });
  protected readonly selectedPicks = computed(() =>
    this.picks().filter((p) => !this.excluded().has(p.prompt.id) && !this.history.isSaved(p.prompt))
  );
  protected search = "";

  private searchTimer?: ReturnType<typeof setTimeout>;
  /** Drops the answers of an earlier provider or search. */
  private request = 0;

  ngOnInit(): void {
    void this.history.refreshSaved();
    this.reload();
  }

  ngOnDestroy(): void {
    clearTimeout(this.searchTimer);
    this.request++;
  }

  protected selectProvider(provider: HistoryProvider): void {
    if (provider === this.history.provider()) return;
    this.history.setProvider(provider);
    this.excluded.set(new Set());
    this.reload();
  }

  protected onSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.load(false), 300);
  }

  protected reload(): void {
    this.prompts.set([]);
    void this.load(false);
    void this.loadEstimate();
  }

  protected async load(more: boolean): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    this.failed.set(false);
    try {
      const page = await this.history.list(more ? this.prompts().length : 0, PAGE_SIZE, this.search);
      if (request !== this.request) return;
      const known = new Set(more ? this.prompts().map((p) => p.id) : []);
      this.prompts.set([...(more ? this.prompts() : []), ...page.prompts.filter((p) => !known.has(p.id))]);
      this.hasMore.set(page.hasMore);
    } catch (err) {
      if (request !== this.request) return;
      console.error("[prompt-history] list failed", err);
      this.failed.set(true);
    }
    this.loading.set(false);
  }

  private async loadEstimate(): Promise<void> {
    const provider = this.history.provider();
    this.estimate.set(null);
    try {
      const estimate = await this.history.estimate();
      if (provider === this.history.provider()) this.estimate.set(estimate);
    } catch {
      // Without an estimate the scan is not offered.
    }
  }

  protected startScan(): void {
    this.excluded.set(new Set());
    void this.history.scan();
  }

  protected togglePick(id: string): void {
    this.excluded.update((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected async savePicks(): Promise<void> {
    const picks = this.selectedPicks();
    if (!picks.length || this.saving()) return;
    this.saving.set(true);
    let saved = 0;
    for (const pick of picks) {
      try {
        await this.history.save(pick.prompt, pick.text);
        saved++;
      } catch (err) {
        console.error("[prompt-history] save failed", err);
      }
    }
    this.saving.set(false);
    if (saved < picks.length) {
      this.swal.error(this.translate.instant("PROMPT_ARCHIVE.SAVE_PARTIAL", { saved, total: picks.length }));
      return;
    }
    this.history.clearScan();
    this.picksSaved.emit();
  }

  protected async saveOne(prompt: HistoryPrompt): Promise<void> {
    if (this.savingId()) return;
    this.savingId.set(prompt.id);
    try {
      await this.history.save(prompt);
    } catch {
      this.swal.error(this.translate.instant("MESSAGE.Generic error"));
    }
    this.savingId.set(null);
  }

  protected toggleExpanded(id: string): void {
    this.expanded.update((e) => (e === id ? null : id));
  }

  protected number(value: number): string {
    return value.toLocaleString(this.translate.currentLang || "en");
  }

  /** Rounded to the hundreds: it is an estimate. */
  protected tokens(value: number): string {
    return this.number(Math.ceil(value / 100) * 100);
  }

  protected date(timestamp: number): string {
    return new Date(timestamp).toLocaleString(this.translate.currentLang || "en", {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    });
  }
}
