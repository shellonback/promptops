import { TestBed } from '@angular/core/testing';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { OrgPolicyService } from '@core/services/org-policy.service';
import { BUILTIN_PLUGINS } from './builtin-plugins.service';
import { PluginDetailDrawerComponent } from './plugin-detail-drawer.component';
import { RegistryPlugin } from './plugin-registry.service';

const jira = {
  id: 1, plugin_id: 'acme.jira', slug: 'jira', name: 'Jira', category: 'tasks', status: 'published', description: 'Issues on the board',
  repo_url: 'https://github.com/acme/jira', version: '1.3.0', commit_sha: '3f9a1c7e2b4d5f60718293a4b5c6d7e8f9012345', bundle_sha256: 'a'.repeat(64), source_dir: null,
  manifest: {
    id: 'acme.jira', version: '1.3.0', category: 'tasks', entry: 'dist/plugin.js', minAppVersion: '2.1.0', license: 'MIT',
    permissions: ['tasks:read', 'net:acme.atlassian.net'],
    contributes: { pages: [{ id: 'jql', title: 'Jira search', place: 'sidebar' }], sessionButtons: [{ id: 't', title: 'Ticket', place: 'composer' }], skills: [{ name: 'triage' }] },
    config: { fields: [{ key: 'token', type: 'secret', label: 'API token', required: true }] },
  },
  publisher: { id: 1, kind: 'team', handle: 'acme', display_name: 'Acme', website: null, avatar_url: null, verified: false, verified_at: null, plugins_count: 1 },
  installs_count: 3, updated_at: '2026-11-20T10:00:00Z',
} as unknown as RegistryPlugin;

describe('PluginDetailDrawerComponent: detail sheet', () => {
  beforeEach(() => TestBed.configureTestingModule({
    imports: [PluginDetailDrawerComponent, TranslateModule.forRoot()],
    providers: [{ provide: OrgPolicyService, useValue: { autoApproveAllowed: () => true, canEnableBuiltinPlugins: () => true } }],
  }));

  function render(target: unknown) {
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('en', { PLUGINS_PERMS: { net: 'Connect to {{host}} over HTTPS', 'tasks:read': 'Read tasks' } });
    translate.use('en');
    const f = TestBed.createComponent(PluginDetailDrawerComponent);
    f.componentRef.setInput('target', target);
    f.componentRef.setInput('publisher', { handle: 'acme', avatar: null, verified: false, kind: 'team' });
    f.componentRef.setInput('canInstall', true);
    f.detectChanges();
    return f;
  }

  it('reads contributes, settings, permissions and details from the manifest', () => {
    const f = render({ kind: 'registry', plugin: jira });
    const text = (f.nativeElement as HTMLElement).textContent ?? '';
    expect(f.componentInstance.adds()).toEqual([
      { kind: 'Page', text: '“Jira search” in the session sidebar' },
      { kind: 'Button', text: '“Ticket” in the spawn composer, next to attach and voice' },
      { kind: 'Skill', text: '“triage”' },
    ]);
    expect(text).toContain('Requires PromptOps 2.1.0+');
    expect(text).toContain('Connect to acme.atlassian.net over HTTPS');
    expect(text).toContain('API token');
    expect(text).toContain('3f9a1c7');
    expect(text).toContain('MIT');
    expect(text).toContain('Community');
    expect(text).toContain('View source on GitHub');
  });

  it('asks for the permissions before installing', () => {
    const f = render({ kind: 'registry', plugin: jira });
    let installed: RegistryPlugin | null = null;
    f.componentInstance.install.subscribe((p) => (installed = p));
    (f.nativeElement.querySelector('.pd-primary') as HTMLButtonElement).click();
    f.detectChanges();
    expect(f.nativeElement.querySelector('.pd-approve')).not.toBeNull();
    const confirm = [...f.nativeElement.querySelectorAll('.pd-approve .pd-primary')] as HTMLButtonElement[];
    confirm[0].click();
    expect(installed as unknown).toBe(jira);
  });

  it('a built-in shows where it lives and no repository', () => {
    const f = render({ kind: 'builtin', plugin: BUILTIN_PLUGINS[0] });
    const text = (f.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Built into PromptOps');
    expect(text).toContain(BUILTIN_PLUGINS[0].where);
    expect(text).not.toContain('View source on GitHub');
    expect(f.nativeElement.querySelector('input[role="switch"]')).not.toBeNull();
  });
});
