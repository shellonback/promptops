import { ChangeDetectionStrategy, Component, computed, inject, OnDestroy, OnInit, signal } from "@angular/core";
import { TranslateModule, TranslateService } from "@ngx-translate/core";
import { FormsModule } from "@angular/forms";
import { ActivatedRoute, Router } from "@angular/router";
import { SwalService } from "@core/services/swal.service";
import { PromptQueryService } from "../services/prompt-query.service";
import { PromptHistoryService } from "../services/prompt-history.service";
import { PromptHistoryComponent } from "../prompt-history/prompt-history.component";
import { Prompt } from "@core/models/prompt";
import { CategoryNamePipe } from "@core/category-name.pipe";
import { PromptInjectSessionModalComponent, PromptInjectTarget } from "@components/prompt-inject-session-modal/prompt-inject-session-modal.component";
import { PromptCategoryInterface } from "@core/interfaces/prompt.interface";
import { AVAILABLE_LANGUAGES } from "@components/language-picker-modal/language-picker-modal.component";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { PromptInjectionService } from "../../sessions/services/prompt-injection.service";
import { Store } from "@ngrx/store";
import { createSession } from "../../../../../store/sessions/session.actions";

/** Local library: nobody to publish to or share with, so two tabs. */
type TabType = "all" | "starred";
type ViewType = "archive" | "history";

@Component({
  selector: "app-prompt-list",
  standalone: true,
  imports: [FormsModule, TranslateModule, CategoryNamePipe, PromptHistoryComponent],
  templateUrl: "./prompt-list.component.html",
  styleUrl: "../prompt-archive.scss",
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class PromptListComponent implements OnInit, OnDestroy {
  protected readonly tabs: { value: TabType; label: string }[] = [
    { value: "all", label: "PROMPTS.All" },
    { value: "starred", label: "PROMPTS.Starred" },
  ];
  protected readonly languages = AVAILABLE_LANGUAGES;
  protected readonly translatingId = signal<number | null>(null);
  /** null until we know whether the archive already holds something. */
  protected readonly view = signal<ViewType | null>(null);
  protected readonly activeTab = signal<TabType>("all");
  protected readonly isOwnTab = computed(() => this.activeTab() === "all");
  protected readonly prompts = signal<Prompt[]>([]);
  protected readonly categories = signal<PromptCategoryInterface[]>([]);
  protected readonly loading = signal(true);
  protected readonly isEmptyArchive = signal(false);
  protected pagination: any = null;

  protected searchQuery = "";
  protected selectedCategoryId: number | null = null;
  protected sortBy = "created_at";

  protected readonly history = inject(PromptHistoryService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly queryService = inject(PromptQueryService);
  private readonly swalService = inject(SwalService);
  private readonly translateService = inject(TranslateService);
  private readonly modalService = inject(NgbModal);
  private readonly promptInjection = inject(PromptInjectionService);
  private readonly store = inject(Store);

  private searchTimer?: ReturnType<typeof setTimeout>;
  private request = 0;

  async ngOnInit(): Promise<void> {
    void this.loadCategories();
    await this.loadData();
    // First visit: start from the prompts already written, not from an empty archive.
    if (this.view() === null) {
      this.view.set(this.isEmptyArchive() && this.history.available ? "history" : "archive");
    }
  }

  ngOnDestroy(): void {
    clearTimeout(this.searchTimer);
  }

  protected setView(view: ViewType): void {
    if (this.view() === view) return;
    this.view.set(view);
    if (view === "archive") void this.loadData();
  }

  protected showSaved(): void {
    this.activeTab.set("all");
    this.searchQuery = "";
    this.selectedCategoryId = null;
    this.sortBy = "created_at";
    this.setView("archive");
  }

  protected setTab(tab: TabType): void {
    if (this.activeTab() === tab) return;
    this.activeTab.set(tab);
    void this.loadData();
  }

  protected onSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.loadData(), 300);
  }

  protected emptyKey(): string {
    if (this.searchQuery) return "PROMPT_ARCHIVE.NO_MATCH";
    if (this.activeTab() === "starred") return "PROMPTS.No starred prompts";
    return "COMMON.No data";
  }

  protected async loadData(page = 1): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    try {
      const { prompts, pagination } = await this.fetch(page);
      if (request !== this.request) return;
      this.prompts.set(prompts);
      this.pagination = pagination;
      this.isEmptyArchive.set(
        this.activeTab() === "all" && !this.searchQuery && !this.selectedCategoryId && pagination?.total === 0
      );
    } catch (err: any) {
      if (request !== this.request) return;
      this.showError(err);
    }
    this.loading.set(false);
  }

  private async fetch(page: number): Promise<{ prompts: Prompt[]; pagination: any }> {
    const tab = this.activeTab();
    if (tab === "starred") {
      const q = this.searchQuery.trim().toLowerCase();
      const { prompts } = await this.queryService.getStarredPrompts();
      return {
        prompts: (prompts ?? []).filter((p) => !q || `${p.title} ${p.body}`.toLowerCase().includes(q)),
        pagination: null,
      };
    }
    const result = await this.queryService.getList({
      searchQuery: this.searchQuery.trim() || null,
      category_id: this.selectedCategoryId,
      page,
      perPage: 20,
      fieldSort: this.sortBy,
      fieldDir: this.sortBy === "title" ? "asc" : "desc",
    } as any);
    return { prompts: result.prompts(), pagination: result.pagination };
  }

  private async loadCategories(): Promise<void> {
    await this.queryService.loadCategories();
    this.categories.set(this.queryService.categories());
  }

  // Actions

  protected openPrompt(prompt: Prompt): void {
    this.router.navigate([prompt.id], { relativeTo: this.route });
  }

  protected handleAddEntity(): void {
    this.queryService.clearEntitySelected();
    this.router.navigate(["new"], { relativeTo: this.route });
  }

  /** Replaces the text; the original stays in the version history. */
  protected async translatePrompt(prompt: Prompt, select: HTMLSelectElement): Promise<void> {
    const language = select.value;
    select.value = "";
    if (!language || this.translatingId() !== null) return;
    this.translatingId.set(prompt.id!);
    try {
      const [text] = await this.history.translateTexts(
        [{ title: prompt.title ?? "", notes: prompt.notes ?? "", body: prompt.body ?? "" }],
        language
      );
      await this.queryService.updateEntity({ id: prompt.id, ...text, notes: text.notes || null });
      await this.loadData(this.pagination?.current_page ?? 1);
    } catch (err) {
      console.error("[prompt-list] translation failed", err);
      this.swalService.error(this.translateService.instant("PROMPT_ARCHIVE.TRANSLATE_ERROR"));
    }
    this.translatingId.set(null);
  }

  protected async toggleStar(prompt: Prompt): Promise<void> {
    try {
      const { starred } = await this.queryService.toggleStar(prompt.id!);
      // An unstarred prompt leaves the Starred tab right away.
      this.prompts.update((list) => list
        .map((p) => (p.id === prompt.id ? ({ ...p, is_starred: starred } as Prompt) : p))
        .filter((p) => this.isOwnTab() || p.is_starred));
    } catch (err: any) {
      this.showError(err);
    }
  }

  private showError(err: any): void {
    this.swalService.error(err?.message || this.translateService.instant("MESSAGE.Generic error"));
  }

  protected injectToSession(prompt: Prompt): void {
    try {
      const ref = this.modalService.open(PromptInjectSessionModalComponent, {
        centered: true,
        size: 'md',
      });
      ref.componentInstance.promptTitle = prompt.title || '';
      ref.componentInstance.promptBody = prompt.body || '';

      ref.result.then(
        async (target: PromptInjectTarget) => {
          const text = prompt.body || '';
          if (target.type === 'session') {
            try {
              // Wakes a parked session first, then writes the prompt.
              const sent = await this.promptInjection.injectIntoSession(target.session, text);
              if (!sent) throw new Error('not sent');
              this.swalService.success(this.translateService.instant('PROMPTS.Prompt sent to session'));
            } catch {
              this.swalService.error(this.translateService.instant('MESSAGE.Generic error'));
            }
          } else if (target.type === 'new') {
            this.store.dispatch(createSession({
              ...target.createResult,
              initialPrompt: text,
            }));
            this.swalService.success(this.translateService.instant('PROMPTS.Prompt sent to new session'));
          }
        },
        () => {},
      );
    } catch (err) {
      this.swalService.error(this.translateService.instant('MESSAGE.Generic error'));
    }
  }

  protected deletePrompt(prompt: Prompt): void {
    this.swalService.confirm(
      this.translateService.instant("MESSAGE.Delete prompt", {
        prompt: prompt.title,
      }),
      this.translateService.instant(
        "MESSAGE.Are you sure you want to proceed? This action cannot be undone"
      ),
      () => {
        this.queryService
          .deleteEntity(prompt.id!)
          .then(() => {
            this.swalService.success(
              this.translateService.instant(
                "MESSAGE.prompt successfully deleted"
              )
            );
            this.loadData();
          })
          .catch((err: any) => {
            this.swalService.error(
              err?.message ||
                this.translateService.instant("MESSAGE.Generic error")
            );
          });
      }
    );
  }
}
