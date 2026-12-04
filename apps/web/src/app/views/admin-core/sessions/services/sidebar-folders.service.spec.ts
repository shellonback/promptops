import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { EMPTY, of, throwError } from 'rxjs';
import { Actions } from '@ngrx/effects';
import { SidebarFolder, SidebarFolderApiService } from './sidebar-folder-api.service';
import { SessionProfilesService } from './session-profiles.service';
import { SidebarFoldersService, clearSidebarFoldersCache } from './sidebar-folders.service';

const folder = (id: string, workspaceIds: string[] = [], sessionIds: string[] = []): SidebarFolder =>
  ({ id, name: id, color: null, sortOrder: 0, workspaceIds, sessionIds });
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('SidebarFoldersService (local copy)', () => {
  let remote: SidebarFolder[];
  let api: jasmine.SpyObj<SidebarFolderApiService>;

  const boot = async (): Promise<SidebarFoldersService> => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: SidebarFolderApiService, useValue: api },
        { provide: Actions, useValue: EMPTY },
        { provide: SessionProfilesService, useValue: { activeProfileId: signal<string | null>(null), whenActiveResolved: () => Promise.resolve() } },
      ],
    });
    const svc = TestBed.inject(SidebarFoldersService);
    await settle();
    return svc;
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
    remote = [folder('f1', ['w1', 'w2'], ['s1']), folder('f2')];
    api = jasmine.createSpyObj<SidebarFolderApiService>('api', ['list', 'assign', 'delete', 'update', 'create', 'reorder']);
    api.list.and.callFake(() => of(remote));
    api.assign.and.returnValue(of(undefined));
    api.delete.and.returnValue(of(undefined));
  });
  afterEach(() => localStorage.clear());

  it('shows the stored copy at once on the next start, before any answer', async () => {
    await boot();
    api.list.and.returnValue(throwError(() => ({ status: 0 })));
    const svc = await boot();
    expect(svc.folders().map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(svc.workspaceFolderMap().get('w1')).toBe('f1');
  });

  it('an empty or short remote list never empties the folders, and the server is written back', async () => {
    const svc = await boot();
    remote = [];
    await svc.load();
    await settle();
    expect(svc.folders().map((f) => f.id)).toEqual(['f1', 'f2']);
    remote = [folder('f1'), folder('f2')];
    await svc.load();
    await settle();
    expect(svc.workspaceFolderMap().get('w2')).toBe('f1');
    expect(svc.sessionFolderMap().get('s1')).toBe('f1');
    expect(api.assign).toHaveBeenCalledWith({ folderId: 'f1', workspaceIds: ['w1', 'w2'], sessionIds: ['s1'] });
  });

  it('a "folder not found" from the server leaves the folder on screen', async () => {
    const svc = await boot();
    api.assign.and.returnValue(throwError(() => ({ status: 404 })));
    remote = [folder('f2')];
    await svc.load();
    await settle();
    expect(svc.folders().map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(svc.workspaceFolderMap().get('w1')).toBe('f1');
  });

  it('a move made offline survives a restart and a stale remote list', async () => {
    let svc = await boot();
    api.assign.and.returnValue(throwError(() => ({ status: 0 })));
    await svc.assignWorkspace('w1', 'f2');
    svc = await boot();
    expect(svc.workspaceFolderMap().get('w1')).toBe('f2');
  });

  it('logout keeps folders and members, drops paths and names; another account starts clean', async () => {
    let svc = await boot();
    svc.remember(
      [{ id: 'w1', name: 'proj', projectPath: '/secret/path', activeSessionsCount: 1, createdAt: '', updatedAt: '' }],
      [{ dbId: 's1', name: 'my session' }],
    );
    clearSidebarFoldersCache();
    expect(JSON.stringify({ ...localStorage })).not.toContain('/secret/path');
    expect(JSON.stringify({ ...localStorage })).not.toContain('my session');
    api.list.and.returnValue(throwError(() => ({ status: 0 })));
    svc = await boot();
    expect(svc.workspaceFolderMap().get('w1')).toBe('f1');
    localStorage.setItem('user', JSON.stringify({ id: 8 }));
    svc = await boot();
    expect(svc.folders()).toEqual([]);
  });

  it('adopts the pre-update cache once', async () => {
    localStorage.setItem('promptops_sidebar_folders_cache_v1', JSON.stringify([folder('old', ['w9'])]));
    api.list.and.returnValue(throwError(() => ({ status: 0 })));
    const svc = await boot();
    expect(svc.workspaceFolderMap().get('w9')).toBe('old');
    expect(localStorage.getItem('promptops_sidebar_folders_cache_v1')).toBeNull();
  });
});
