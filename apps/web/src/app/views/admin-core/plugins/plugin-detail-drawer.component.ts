import { CUSTOM_ELEMENTS_SCHEMA, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { EscCloseDirective } from '../../../common/esc-close.directive';
import { BuiltinKey, BuiltinPlugin, BuiltinPluginsService } from './builtin-plugins.service';
import { declaredProviders } from './plugin-providers';
import { InstalledPlugin, PLUGIN_CATEGORIES, RegistryPlugin, describePermission } from './plugin-registry.service';
import { VerifiedBadgeComponent } from './verified-badge.component';

/** Who signs the plugin, as the card shows it. */
export interface PluginDetailPublisher { handle: string; avatar: string | null; verified: boolean; kind: 'user' | 'team' }

/** What the detail sheet shows: a registry plugin (or one from the official index) or a built-in. */
export type PluginDetailTarget = { kind: 'registry'; plugin: RegistryPlugin } | { kind: 'builtin'; plugin: BuiltinPlugin };

/** A "More like this" entry: ready to display, a click reopens the sheet on it. */
export interface PluginDetailRelated { key: string; name: string; owner: string; sub: string; target: PluginDetailTarget }

const PAGE_PLACE: Record<string, string> = { menu: 'in the side menu', sidebar: 'in the session sidebar' };
const BUTTON_PLACE: Record<string, string> = {
  terminal: 'under each agent terminal',
  header: 'in the session header',
  composer: 'in the spawn composer, next to attach and voice',
  runtime: 'in the AI Squad · Goal · Worker row',
};
const FIELD_TYPE: Record<string, string> = {
  text: 'text', secret: 'secret, stored encrypted', number: 'number', boolean: 'on/off', select: 'choice', multiselect: 'multiple choice', url: 'address',
};

/**
 * Plugin detail sheet: side panel opened by clicking a catalog card.
 * Shows what it adds, what it accesses and where it comes from. The actions (install, uninstall,
 * feedback, turn on/off) stay with the Plugins page: here they are only emitted.
 */
@Component({
  selector: 'app-plugin-detail-drawer',
  standalone: true,
  imports: [EscCloseDirective, VerifiedBadgeComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <div class="pd-backdrop" (click)="closed.emit()"></div>
    <aside class="pd" role="dialog" aria-modal="true" [attr.aria-label]="name() + ' details'" appEscClose (escClose)="closed.emit()">
      <header class="pd-head">
        <span class="pd-avatar-wrap">
          @if (avatar(); as src) { <img class="pd-avatar" [class.pd-avatar-brand]="publisher().handle === 'promptops'" [src]="src" alt="" width="44" height="44" (error)="avatarBroken.set(true)"> }
          @else { <span class="pd-avatar pd-avatar-fallback">{{ publisher().handle.charAt(0) }}</span> }
        </span>
        <div class="pd-title">
          <h2><span class="pd-owner">{{ publisher().handle }}/</span>{{ name() }}</h2>
          <div class="pd-badges">
            @if (builtinPlugin()) { <span class="pd-badge">Built into PromptOps</span> }
            @if (publisher().verified) {
              <span class="pd-badge"><app-verified-badge [verified]="true" [kind]="publisher().kind" [size]="12" />{{ publisher().handle === 'promptops' || builtinPlugin() ? 'Official' : 'Verified' }}</span>
            } @else { <span class="pd-badge">Community</span> }
            <span class="pd-badge">{{ categoryText() }}</span>
            @if (registryPlugin()?.version; as v) { <span class="pd-badge">v{{ v }}</span> }
            @if (installs() !== null) { <span class="pd-badge">{{ installsLabel(installs()!) }}</span> }
          </div>
        </div>
        <button type="button" class="pd-close" (click)="closed.emit()" title="Close (Esc)" aria-label="Close"><iconify-icon icon="lucide:circle-x" width="20" aria-hidden="true"></iconify-icon></button>
      </header>

      <div class="pd-body">
        <p class="pd-desc" [class.is-empty]="!description()">{{ description() || 'No description yet.' }}</p>

        <!-- Actions: the same as the card -->
        <div class="pd-actions">
          @if (builtinPlugin(); as b) {
            @if (builtin.isInstalled(b.key)) {
              <label class="pd-switch" [attr.title]="builtin.isOn(b.key) ? 'Turn it off: it disappears from the app' : 'Turn it on'">
                <input class="form-check-input" type="checkbox" role="switch" [checked]="builtin.isOn(b.key)" (change)="builtinToggled.emit({ key: b.key, on: $any($event.target).checked })" [attr.aria-label]="'Enable ' + b.name">
                <span>{{ builtin.isOn(b.key) ? 'On' : 'Off' }}</span>
              </label>
              <span class="pd-grow"></span>
              <button type="button" class="pd-btn" title="Remove it from Installed. It stays in the Catalog, ready to install again." (click)="builtinInstalled.emit({ key: b.key, installed: false })">Uninstall</button>
            } @else {
              <span class="pd-grow"></span>
              <button type="button" class="pd-primary" (click)="builtinInstalled.emit({ key: b.key, installed: true })">Install</button>
            }
          }
          @if (registryPlugin(); as p) {
            @if (installed(); as inst) {
              <span class="pd-installed"><iconify-icon icon="lucide:circle-check" width="14" aria-hidden="true"></iconify-icon>{{ inst.dev ? 'Installed · local' : 'Installed v' + inst.version }}</span>
              <span class="pd-grow"></span>
              @if (canInstall() && !confirming() && !inst.dev && inst.bundleSha256 !== p.bundle_sha256) {
                <button type="button" class="pd-primary" [disabled]="saving()" (click)="confirming.set(true)">Update to v{{ p.version }}</button>
              }
              <button type="button" class="pd-btn" title="Tell the author what is wrong or what is missing" (click)="feedback.emit(p)">Feedback</button>
              <button type="button" class="pd-btn" [disabled]="saving()" (click)="uninstall.emit(inst)">Uninstall</button>
            } @else if (canInstall()) {
              <span class="pd-grow"></span>
              @if (!confirming()) { <button type="button" class="pd-primary" [disabled]="saving()" (click)="confirming.set(true)">Install</button> }
            } @else {
              <span class="pd-note">Install it from the PromptOps desktop app.</span>
            }
            @if (p.repo_url) {
              <a class="pd-btn pd-source" [href]="p.repo_url" target="_blank" rel="noopener noreferrer"><iconify-icon icon="mdi:github" width="14" aria-hidden="true"></iconify-icon>View source on GitHub</a>
            }
          }
        </div>

        @if (confirming() && registryPlugin(); as p) {
          <!-- Same explicit approval as the card: permissions first, then the download -->
          <div class="pd-approve" role="group" aria-label="Approve permissions">
            <div class="pd-approve-title">{{ p.name }} will be able to:</div>
            <ul>
              @for (perm of permissions(); track perm) { <li>{{ describe(perm) }}</li> }
              @if (!permissions().length) { <li>Nothing outside its sandbox</li> }
            </ul>
            <div class="pd-muted">It can never read your prompts, files, terminal or PromptOps account.</div>
            @if (error()) { <div class="pd-error" role="alert">{{ error() }}</div> }
            <div class="pd-approve-actions">
              <button type="button" class="pd-btn" (click)="confirming.set(false)">Cancel</button>
              <button type="button" class="pd-primary" [disabled]="saving()" (click)="install.emit(p)">Install and enable</button>
            </div>
          </div>
        } @else if (error()) { <div class="pd-error" role="alert">{{ error() }}</div> }

        @if (minVersion(); as v) { <p class="pd-requires">Requires PromptOps {{ v }}+</p> }

        <section class="pd-section">
          <div class="pd-h" role="heading" aria-level="3">What it adds</div>
          @if (builtinPlugin(); as b) {
            <ul class="pd-list"><li><span class="pd-k">Where</span><span>{{ b.where }}</span></li></ul>
          } @else if (adds().length) {
            <ul class="pd-list">
              @for (a of adds(); track $index) { <li><span class="pd-k">{{ a.kind }}</span><span>{{ a.text }}</span></li> }
            </ul>
          } @else {
            <p class="pd-muted">It works in the {{ categoryText() }} section, without its own page or buttons.</p>
          }
          @if (settings().length) {
            <div class="pd-h4" role="heading" aria-level="4">Settings</div>
            <ul class="pd-list">
              @for (f of settings(); track f.key) { <li><span class="pd-k">{{ f.label }}</span><span>{{ f.type }}{{ f.required ? ' · required' : '' }}</span></li> }
            </ul>
          }
          @if (providers().length) {
            <div class="pd-h4" role="heading" aria-level="4">Tested with</div>
            <div class="pd-providers">
              @for (pr of providers(); track pr.id) { <span class="pd-provider"><img [src]="pr.logo" alt="" width="16" height="16">{{ pr.label }}</span> }
            </div>
          }
        </section>

        <section class="pd-section">
          <div class="pd-h" role="heading" aria-level="3">Access</div>
          @if (builtinPlugin()) {
            <p class="pd-muted">Part of the signed PromptOps app: it runs with the app, there is nothing to download and no third-party code.</p>
          } @else {
            <ul class="pd-perms">
              @for (perm of permissions(); track perm) { <li>{{ describe(perm) }}</li> }
              @if (!permissions().length) { <li>Nothing outside its sandbox</li> }
            </ul>
            <p class="pd-muted">It runs in a sandbox and can never read your prompts, files, terminal or PromptOps account.</p>
          }
        </section>

        <section class="pd-section">
          <div class="pd-h" role="heading" aria-level="3">Details</div>
          <dl class="pd-details">
            <dt>Publisher</dt>
            <dd><span class="pd-pub">{{ publisher().handle }} @if (publisher().verified) { <app-verified-badge [verified]="true" [kind]="publisher().kind" [size]="13" /> }</span></dd>
            @if (builtinPlugin()) {
              <dt>Version</dt><dd>Ships with the app</dd>
            } @else {
              <dt>Version</dt><dd>{{ registryPlugin()?.version ? 'v' + registryPlugin()!.version : '—' }}</dd>
              <dt>Requires</dt><dd>{{ minVersion() ? 'PromptOps ' + minVersion() + '+' : 'Any recent version' }}</dd>
            }
            <dt>Category</dt><dd>{{ categoryText() }}</dd>
            @if (updated()) { <dt>Updated</dt><dd>{{ updated() }}</dd> }
            <dt>Plugin id</dt><dd class="pd-mono">{{ pluginId() }}</dd>
            @if (registryPlugin(); as p) {
              @if (p.commit_sha) { <dt>Commit</dt><dd class="pd-mono" [attr.title]="p.commit_sha">{{ p.commit_sha.slice(0, 7) }}</dd> }
              @if (p.bundle_sha256) { <dt>Bundle SHA-256</dt><dd class="pd-mono pd-hash" [attr.title]="p.bundle_sha256">{{ p.bundle_sha256 }}</dd> }
              @if (license()) { <dt>License</dt><dd>{{ license() }}</dd> }
            }
          </dl>
        </section>

        @if (related().length) {
          <section class="pd-section">
            <div class="pd-h" role="heading" aria-level="3">More like this</div>
            <div class="pd-related">
              @for (r of related(); track r.key) {
                <button type="button" class="pd-rel" (click)="openRelated.emit(r.target)">
                  <span class="pd-rel-name"><span class="pd-owner">{{ r.owner }}/</span>{{ r.name }}</span>
                  <span class="pd-rel-sub">{{ r.sub }}</span>
                </button>
              }
            </div>
          </section>
        }
      </div>
    </aside>
  `,
  styles: [`
    :host { --pd-bg: var(--po-page-surface, var(--po-bg-2, #fff)); --pd-soft: var(--po-page-soft, var(--po-bg-3, #f4f4f5));
      --pd-ink: var(--po-page-ink, var(--po-text-primary, #18181b)); --pd-muted: var(--po-page-muted, var(--po-text-secondary, #71717a)); --pd-line: var(--po-page-border, var(--po-border-subtle, #e4e4e7)); }
    .pd-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, .35); z-index: 1080; }
    .pd { position: fixed; z-index: 1081; top: 0; right: 0; bottom: 0; width: min(520px, 100vw); display: flex; flex-direction: column;
      background: var(--pd-bg); color: var(--pd-ink); border-left: 1px solid var(--pd-line); }
    .pd button { font: inherit; cursor: pointer; }
    .pd button:disabled { opacity: .45; cursor: not-allowed; }
    .pd button:focus-visible, .pd a:focus-visible, .pd input:focus-visible { outline: 2px solid var(--pd-ink); outline-offset: 2px; }
    .pd-head { display: flex; align-items: flex-start; gap: 14px; padding: 20px 20px 16px; border-bottom: 1px solid var(--pd-line); }
    .pd-avatar-wrap { flex: none; display: inline-flex; }
    .pd-avatar { width: 44px; height: 44px; border-radius: var(--po-radius-md, 8px); object-fit: contain; background: var(--pd-soft); }
    .pd-avatar-brand { background: #fff; padding: 3px; }
    .pd-avatar-fallback { display: inline-flex; align-items: center; justify-content: center; font-size: 18px; font-weight: 600; text-transform: uppercase; color: var(--pd-muted); }
    .pd-title { flex: 1; min-width: 0; }
    .pd-title h2 { margin: 0 0 8px; font-size: 17px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
    .pd-owner { color: var(--pd-muted); font-weight: 400; }
    .pd-badges { display: flex; flex-wrap: wrap; gap: 6px; }
    .pd-badge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; line-height: 18px; padding: 0 7px; border: 1px solid var(--pd-line); border-radius: var(--po-radius-sm, 4px); color: var(--pd-muted); white-space: nowrap; }
    .pd-close { flex: none; background: none; border: 0; padding: 2px; color: var(--pd-muted); line-height: 0; }
    .pd-close:hover { color: var(--pd-ink); }
    .pd-body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 16px 20px 28px; }
    .pd-desc { margin: 0 0 14px; font-size: 13px; line-height: 1.6; color: var(--pd-ink); }
    .pd-desc.is-empty { font-style: italic; color: var(--pd-muted); }
    .pd-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px 14px; padding: 12px 0; border-top: 1px solid var(--pd-line); border-bottom: 1px solid var(--pd-line); }
    .pd-grow { flex: 1; }
    .pd-primary { border: 1px solid var(--pd-ink); border-radius: var(--po-radius-md, 6px); padding: 7px 13px; font-size: 12px; background: var(--pd-ink); color: var(--pd-bg); white-space: nowrap; }
    .pd-primary:hover:not(:disabled) { opacity: .85; }
    .pd-btn { background: none; border: 0; padding: 4px 0; color: var(--pd-muted); font-size: 12px; white-space: nowrap; text-decoration: none; }
    .pd-btn:hover:not(:disabled) { color: var(--pd-ink); text-decoration: underline; text-underline-offset: 3px; }
    .pd-source { display: inline-flex; align-items: center; gap: 5px; order: -1; }
    .pd-installed { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--pd-muted); white-space: nowrap; }
    .pd-installed iconify-icon { color: var(--po-success, #3fb950); }
    .pd-note { font-size: 12px; color: var(--pd-muted); }
    .pd-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--pd-muted); margin: 0; cursor: pointer; }
    .pd-switch .form-check-input { margin: 0; width: 2.1em; height: 1.15em; cursor: pointer; float: none; border-radius: 2em; background-position: left center; }
    .pd-switch .form-check-input:checked { background-position: right center; }
    .pd-approve { margin-top: 12px; padding: 12px; border: 1px solid var(--pd-line); border-radius: var(--po-radius-md, 6px); background: var(--pd-soft); font-size: 13px; }
    .pd-approve-title { font-weight: 600; margin-bottom: 6px; }
    .pd-approve ul { margin: 0 0 8px; padding-left: 18px; color: var(--pd-muted); }
    .pd-approve-actions { display: flex; justify-content: flex-end; align-items: center; gap: 16px; margin-top: 10px; }
    .pd-error { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--po-error, #f85149); border-radius: var(--po-radius-md, 6px); font-size: 12px; }
    .pd-requires { margin: 12px 0 0; font-size: 12px; color: var(--pd-muted); }
    .pd-section { margin-top: 20px; }
    .pd-h { margin: 0 0 8px; font-size: 13px; font-weight: 600; }
    .pd-h4 { margin: 12px 0 6px; font-size: 12px; font-weight: 600; color: var(--pd-muted); }
    .pd-muted { margin: 0; font-size: 12px; line-height: 1.55; color: var(--pd-muted); }
    .pd-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
    .pd-list li { display: flex; gap: 10px; font-size: 12px; line-height: 1.5; min-width: 0; }
    .pd-list li > span:last-child { min-width: 0; overflow-wrap: anywhere; }
    .pd-k { flex: none; width: 120px; color: var(--pd-muted); overflow-wrap: anywhere; }
    .pd-perms { margin: 0 0 8px; padding-left: 18px; font-size: 12px; line-height: 1.6; }
    .pd-providers { display: flex; flex-wrap: wrap; gap: 6px 14px; }
    .pd-provider { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; }
    .pd-provider img { width: 16px; height: 16px; object-fit: contain; border-radius: 4px; }
    .pd-details { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 6px 12px; margin: 0; font-size: 12px; }
    .pd-details dt { font-weight: 400; color: var(--pd-muted); }
    .pd-details dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
    .pd-pub { display: inline-flex; align-items: center; gap: 4px; }
    .pd-mono { font-family: var(--po-font-mono, ui-monospace, monospace); font-size: 11px; }
    .pd-hash { word-break: break-all; }
    .pd-related { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    @media (max-width: 480px) { .pd-related { grid-template-columns: minmax(0, 1fr); } .pd-details { grid-template-columns: 96px minmax(0, 1fr); } .pd-k { width: 96px; } }
    .pd-rel { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; padding: 10px 12px; text-align: left;
      border: 1px solid var(--pd-line); border-radius: var(--po-radius-md, 6px); background: var(--pd-bg); color: var(--pd-ink); }
    .pd-rel:hover { background: var(--pd-soft); }
    .pd-rel-name { font-size: 12px; font-weight: 600; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pd-rel-sub { font-size: 11px; color: var(--pd-muted); max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  `],
})
export class PluginDetailDrawerComponent {
  readonly builtin = inject(BuiltinPluginsService);

  readonly target = input.required<PluginDetailTarget>();
  readonly publisher = input.required<PluginDetailPublisher>();
  readonly installed = input<InstalledPlugin | undefined>(undefined);
  readonly related = input<PluginDetailRelated[]>([]);
  /** Outside the desktop app there is no runtime: no Install, only the sheet. */
  readonly canInstall = input(false);
  readonly saving = input(false);
  readonly error = input<string | null>(null);

  readonly closed = output<void>();
  readonly install = output<RegistryPlugin>();
  readonly uninstall = output<InstalledPlugin>();
  readonly feedback = output<RegistryPlugin>();
  readonly openRelated = output<PluginDetailTarget>();
  readonly builtinToggled = output<{ key: BuiltinKey; on: boolean }>();
  readonly builtinInstalled = output<{ key: BuiltinKey; installed: boolean }>();

  private readonly translate = inject(TranslateService);
  readonly describe = (p: string): string => describePermission(p, (key, params) => this.translate.instant(key, params));
  readonly confirming = signal(false);
  readonly avatarBroken = signal(false);

  constructor() {
    // Another sheet (from "More like this") or a successful install closes the approval.
    effect(() => { this.target(); this.installed(); this.confirming.set(false); this.avatarBroken.set(false); });
  }

  readonly registryPlugin = computed(() => { const t = this.target(); return t.kind === 'registry' ? t.plugin : null; });
  readonly builtinPlugin = computed(() => { const t = this.target(); return t.kind === 'builtin' ? t.plugin : null; });

  readonly name = computed(() => this.target().plugin.name);
  readonly description = computed(() => this.target().plugin.description ?? '');
  readonly pluginId = computed(() => { const t = this.target(); return t.kind === 'registry' ? t.plugin.plugin_id : t.plugin.pluginId; });
  readonly avatar = computed(() => (this.avatarBroken() ? null : this.publisher().avatar));
  readonly categoryText = computed(() => {
    const t = this.target();
    return t.kind === 'builtin' ? t.plugin.category : PLUGIN_CATEGORIES.find((c) => c.id === t.plugin.category)?.label ?? t.plugin.category;
  });
  readonly installs = computed(() => this.registryPlugin()?.installs_count ?? null);
  readonly permissions = computed(() => this.registryPlugin()?.manifest?.permissions ?? []);
  readonly providers = computed(() => declaredProviders(this.registryPlugin()?.manifest?.providers));
  readonly minVersion = computed(() => str(this.registryPlugin()?.manifest?.['minAppVersion']));
  readonly license = computed(() => str(this.registryPlugin()?.manifest?.['license']));
  readonly updated = computed(() => {
    const iso = this.registryPlugin()?.updated_at;
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  });

  /** What shows up in the app, read from `contributes` of the approved manifest. */
  readonly adds = computed(() => {
    const c = (this.registryPlugin()?.manifest?.['contributes'] ?? {}) as Record<string, unknown>;
    const out: { kind: string; text: string }[] = [];
    for (const p of list(c['pages'])) out.push({ kind: 'Page', text: `${label(p)} ${PAGE_PLACE[str(p['place']) || 'menu'] ?? ''}`.trim() });
    for (const b of list(c['sessionButtons'])) out.push({ kind: 'Button', text: `${label(b)} ${BUTTON_PLACE[str(b['place']) || 'terminal'] ?? ''}`.trim() });
    for (const a of list(c['actions'])) out.push({ kind: 'Action', text: label(a) });
    for (const s of list(c['skills'])) out.push({ kind: 'Skill', text: label(s) });
    for (const q of list(c['quickActions'])) out.push({ kind: 'Quick action', text: label(q) });
    return out;
  });

  readonly settings = computed(() =>
    (this.registryPlugin()?.manifest?.config?.fields ?? []).map((f) => ({ key: f.key, label: f.label || f.key, type: FIELD_TYPE[f.type] ?? f.type, required: !!f.required })));

  installsLabel(n: number): string {
    const short = n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(n);
    return `${short} ${n === 1 ? 'install' : 'installs'}`;
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
}

function label(o: Record<string, unknown>): string {
  const t = str(o['title']) || str(o['name']) || str(o['label']) || str(o['id']);
  return t ? `“${t}”` : 'Unnamed';
}
