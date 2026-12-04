import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { Actions, ofType } from '@ngrx/effects';
import { deleteWorkspaceSuccess } from '@/store/workspaces/workspace.actions';
import { clearSessions } from '@/store/sessions/session.actions';
import { SidebarFolder, SidebarFolderApiService } from './sidebar-folder-api.service';
import { SessionProfilesService } from './session-profiles.service';
import { WorkspaceSummary } from '@/store/workspaces/workspace.state';
import {
  LocalFolderState,
  MergeResult,
  assignLocal,
  confirmLocal,
  emptyLocalState,
  mergeRemote,
  removeFolderLocal,
} from './sidebar-folders-local';

/**
 * Owns the sidebar-folder state. The copy on this device is the source of
 * truth (see sidebar-folders-local.ts): every change is applied to it first,
 * in one synchronous write, and then sent to the backend. A remote list is
 * merged in, never swapped in, so it cannot take a project out of its folder.
 * Folders are scoped to the active session profile, and so is the local copy.
 */
const LOCAL_KEY_PREFIX = 'promptops_sidebar_folders_local_v1:';
/** Last active profile per account, so the right copy is painted before the desktop answers. */
const PROFILE_HINT_PREFIX = 'promptops_sidebar_folders_profile_v1:';
/** Pre-local cache (plain remote list): read once to seed the local copy. */
const LEGACY_CACHE_KEY = 'promptops_sidebar_folders_cache_v1';

/** Account the copy belongs to: each account has its own, so a login never paints another one's folders. */
function currentUserId(): string {
  try {
    const id = (JSON.parse(localStorage.getItem('user') ?? 'null') as { id?: string | number } | null)?.id;
    return id === undefined || id === null ? 'anon' : String(id);
  } catch {
    return 'anon';
  }
}

function localKey(userId: string, profileId: string | null): string {
  return `${LOCAL_KEY_PREFIX}${userId}:${profileId ?? 'standard'}`;
}

function parseLocalState(raw: string | null): LocalFolderState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalFolderState>;
    return Array.isArray(parsed?.folders) ? ({ ...emptyLocalState(), ...parsed } as LocalFolderState) : null;
  } catch {
    return null;
  }
}

function readLocalState(key: string): LocalFolderState {
  try {
    return parseLocalState(localStorage.getItem(key)) ?? emptyLocalState();
  } catch {
    return emptyLocalState();
  }
}

function readProfileHint(userId: string): string | null {
  try {
    const v = localStorage.getItem(PROFILE_HINT_PREFIX + userId);
    return v && v !== 'standard' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Logout / profile switch. Folders and their members are kept (per account):
 * they are what must never be lost. Only the descriptive part goes — project
 * paths and session names — so nothing readable is left on a shared machine.
 */
export function clearSidebarFoldersCache(): void {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(LOCAL_KEY_PREFIX)) continue;
      const state = parseLocalState(localStorage.getItem(k));
      if (state) localStorage.setItem(k, JSON.stringify({ ...state, workspaceHints: {}, sessionNames: {} }));
    }
  } catch { /* non-critical */ }
}

function isNotFound(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 404;
}

@Injectable({ providedIn: 'root' })
export class SidebarFoldersService {
  private api = inject(SidebarFolderApiService);
  private profiles = inject(SessionProfilesService);
  private actions$ = inject(Actions, { optional: true });

  private stateUser = currentUserId();
  private stateProfile: string | null = this.profiles.activeProfileId() ?? readProfileHint(this.stateUser);
  /** False until the desktop has said which profile is active: until then the last known one is shown. */
  private profileKnown = false;
  private readonly state = signal<LocalFolderState>(readLocalState(localKey(this.stateUser, this.stateProfile)));
  readonly folders = computed<SidebarFolder[]>(() => this.state().folders);
  readonly loading = signal(false);
  private loadRevision = 0;
  private pendingReorders = 0;
  private reorderQueue: Promise<void> = Promise.resolve();
  /** Sync writes already attempted in this run, so a refused one is not resent at every load. */
  private attempted = new Set<string>();

  /** One state change = one signal write + one storage write. */
  private commit(next: LocalFolderState): void {
    if (next === this.state()) return;
    this.state.set(next);
    try { localStorage.setItem(localKey(this.stateUser, this.stateProfile), JSON.stringify(next)); }
    catch { /* non-critical */ }
  }

  /** Point the service at the copy of the current account + profile (no-op when unchanged). */
  private selectCopy(profile: string | null): void {
    const user = currentUserId();
    if (user === this.stateUser && profile === this.stateProfile) return;
    this.stateUser = user;
    this.stateProfile = profile;
    this.attempted.clear();
    this.state.set(readLocalState(localKey(user, profile)));
  }

  /** workspaceId → folderId, for the sidebar's client-side join. */
  readonly workspaceFolderMap = computed<Map<string, string>>(() => {
    const m = new Map<string, string>();
    for (const f of this.folders()) {
      for (const wsId of f.workspaceIds) m.set(wsId, f.id);
    }
    return m;
  });

  /** session dbId (stored id) → folderId, for standalone sessions. */
  readonly sessionFolderMap = computed<Map<string, string>>(() => {
    const m = new Map<string, string>();
    for (const f of this.folders()) {
      for (const sid of f.sessionIds) m.set(sid, f.id);
    }
    return m;
  });

  /** Filed workspaces as last seen, for when the workspace list comes back without them. */
  readonly workspaceHints = computed<WorkspaceSummary[]>(() => {
    const hints = this.state().workspaceHints;
    return [...this.workspaceFolderMap().keys()].flatMap((id) => (hints[id] ? [hints[id]] : []));
  });

  private readonly sessionFolderByName = computed<Map<string, string>>(() => {
    const names = this.state().sessionNames;
    const m = new Map<string, string>();
    for (const [dbId, folderId] of this.sessionFolderMap()) {
      if (names[dbId]) m.set(names[dbId], folderId);
    }
    return m;
  });

  /** Folder of a standalone session: by backend id, or by name while the id is not known yet. */
  folderOfSession(s: { dbId?: string | null; name: string }): string | null {
    if (s.dbId) return this.sessionFolderMap().get(s.dbId) ?? null;
    return this.sessionFolderByName().get(s.name) ?? null;
  }

  /** Record what the filed items look like right now (no-op when nothing changed). */
  remember(workspaces: WorkspaceSummary[], sessions: { dbId?: string | null; name: string }[]): void {
    // Login inside the same app run: switch to that account's copy and load it.
    if (this.profileKnown && currentUserId() !== this.stateUser) this.onProfile(this.profiles.activeProfileId());
    const cur = this.state();
    const wsMap = this.workspaceFolderMap();
    const sMap = this.sessionFolderMap();
    const workspaceHints: Record<string, WorkspaceSummary> = {};
    for (const id of wsMap.keys()) if (cur.workspaceHints[id]) workspaceHints[id] = cur.workspaceHints[id];
    for (const w of workspaces) if (wsMap.has(w.id)) workspaceHints[w.id] = { ...w, activeSessionsCount: 0 };
    const sessionNames: Record<string, string> = {};
    for (const id of sMap.keys()) if (cur.sessionNames[id]) sessionNames[id] = cur.sessionNames[id];
    for (const s of sessions) if (s.dbId && sMap.has(s.dbId)) sessionNames[s.dbId] = s.name;
    if (
      JSON.stringify(workspaceHints) === JSON.stringify(cur.workspaceHints) &&
      JSON.stringify(sessionNames) === JSON.stringify(cur.sessionNames)
    ) return;
    this.commit({ ...cur, workspaceHints, sessionNames });
  }

  constructor() {
    // A workspace deleted on this device leaves its folder with it (no ghost row).
    this.actions$?.pipe(ofType(deleteWorkspaceSuccess)).subscribe(({ workspaceId }) => {
      if (this.workspaceFolderMap().has(workspaceId)) void this.assignWorkspace(workspaceId, null);
    });
    // Load on first injection and again whenever the active profile changes
    // (folders are profile-scoped, so the switch swaps the local copy too).
    // effect() needs an injection context, hence the constructor.
    // Descriptive data leaves memory too when the account logs out.
    this.actions$?.pipe(ofType(clearSessions)).subscribe(() => {
      const cur = this.state();
      this.state.set({ ...cur, workspaceHints: {}, sessionNames: {} });
    });
    // Another window of the app changed the folders: show the same thing here.
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.key !== localKey(this.stateUser, this.stateProfile)) return;
        const next = parseLocalState(e.newValue);
        if (next) this.state.set(next);
      });
    }
    // Load once the active profile is known and again whenever it changes
    // (folders are profile-scoped, so the switch swaps the local copy too).
    // effect() needs an injection context, hence the constructor.
    effect(() => {
      const profile = this.profiles.activeProfileId();
      untracked(() => {
        if (this.profileKnown) this.onProfile(profile);
      });
    });
    void this.profiles.whenActiveResolved().then(() => {
      this.profileKnown = true;
      this.onProfile(this.profiles.activeProfileId());
    });
  }

  /**
   * First start after the update: the old cache holds what the sidebar showed
   * for this account + profile. It becomes the local copy once, then goes.
   */
  private adoptLegacyCache(): void {
    try {
      const raw = localStorage.getItem(LEGACY_CACHE_KEY);
      if (raw === null) return;
      localStorage.removeItem(LEGACY_CACHE_KEY);
      if (this.stateUser === 'anon' || this.state().folders.length > 0) return;
      const legacy = JSON.parse(raw);
      if (Array.isArray(legacy) && legacy.length > 0) {
        this.commit({ ...this.state(), folders: legacy as SidebarFolder[] });
      }
    } catch { /* non-critical */ }
  }

  private onProfile(profile: string | null): void {
    this.selectCopy(profile);
    this.adoptLegacyCache();
    try { localStorage.setItem(PROFILE_HINT_PREFIX + this.stateUser, profile ?? 'standard'); }
    catch { /* non-critical */ }
    void this.load();
  }

  async load(): Promise<void> {
    const revision = ++this.loadRevision;
    await this.profiles.whenActiveResolved();
    const profile = this.profiles.activeProfileId();
    const user = currentUserId();
    this.loading.set(true);
    try {
      const list = await firstValueFrom(this.api.list());
      if (
        revision !== this.loadRevision || this.pendingReorders > 0 ||
        profile !== this.profiles.activeProfileId() || user !== currentUserId()
      ) return;
      // The answer belongs to this account + profile: merge it into that copy only.
      this.selectCopy(profile);
      const result = mergeRemote(this.state(), list);
      this.commit(result.state);
      void this.sync(result);
    } catch {
      /* keep the local copy on a transient failure */
    } finally {
      if (revision === this.loadRevision) this.loading.set(false);
    }
  }

  /**
   * Bring the server back in line with this device. Best-effort: what fails is
   * retried at the next start. Nothing the server answers here changes what is
   * on screen — a refusal (even "folder not found") leaves the local copy as is.
   */
  private async sync(result: MergeResult): Promise<void> {
    const copy = localKey(this.stateUser, this.stateProfile);
    const sameCopy = () => copy === localKey(this.stateUser, this.stateProfile);
    for (const a of result.push) {
      const key = JSON.stringify(a);
      if (this.attempted.has(key)) continue;
      this.attempted.add(key);
      try {
        await firstValueFrom(this.api.assign(a));
        if (!sameCopy()) return;
        let next = this.state();
        for (const id of a.workspaceIds) next = confirmLocal(next, 'workspaceIds', id, a.folderId);
        for (const id of a.sessionIds) next = confirmLocal(next, 'sessionIds', id, a.folderId);
        this.commit(next);
      } catch {
        /* kept locally, sent again at the next start */
      }
    }
    for (const id of result.redelete) {
      try {
        await firstValueFrom(this.api.delete(id));
      } catch (e) {
        if (!isNotFound(e)) continue;
      }
      if (sameCopy()) this.commit(removeFolderLocal(this.state(), id, true));
    }
  }

  async createFolder(name: string, color?: string | null): Promise<SidebarFolder | null> {
    try {
      const folder = await firstValueFrom(this.api.create({ name, color }));
      const cur = this.state();
      if (!cur.folders.some((f) => f.id === folder.id)) {
        this.commit({ ...cur, folders: [...cur.folders, { ...folder, workspaceIds: [], sessionIds: [] }] });
      }
      return folder;
    } catch {
      return null;
    }
  }

  private patchFolder(id: string, patch: Partial<SidebarFolder>): void {
    const cur = this.state();
    this.commit({ ...cur, folders: cur.folders.map((f) => (f.id === id ? { ...f, ...patch } : f)) });
  }

  async renameFolder(id: string, name: string): Promise<void> {
    this.patchFolder(id, { name });
    try {
      await firstValueFrom(this.api.update(id, { name }));
    } catch {
      /* ignore */
    }
  }

  async setFolderColor(id: string, color: string | null): Promise<void> {
    this.patchFolder(id, { color });
    try {
      await firstValueFrom(this.api.update(id, { color }));
    } catch {
      /* ignore */
    }
  }

  /** Contents fall out of any folder — nothing is lost. */
  async deleteFolder(id: string): Promise<void> {
    this.commit(removeFolderLocal(this.state(), id, false));
    try {
      await firstValueFrom(this.api.delete(id));
    } catch (e) {
      if (!isNotFound(e)) return; // stays marked: sent again at the next load
    }
    this.commit(removeFolderLocal(this.state(), id, true));
  }

  async reorderFolders(orderedIds: string[]): Promise<void> {
    const ids = [...new Set(orderedIds)];
    const byId = new Map(this.folders().map(folder => [folder.id, folder]));
    if (ids.length !== byId.size || ids.some(id => !byId.has(id))) return;
    this.commit({ ...this.state(), folders: ids.map((id, sortOrder) => ({ ...byId.get(id)!, sortOrder })) });
    ++this.loadRevision; // Discard loads started before this drag.
    ++this.pendingReorders;
    const write = this.reorderQueue.then(async () => {
      try {
        await firstValueFrom(this.api.reorder(ids));
      } catch {
        console.error('[SidebarFoldersService] Could not save folder order');
      } finally {
        --this.pendingReorders;
      }
    });
    this.reorderQueue = write;
    await write;
    // Only the final drag reloads: an earlier response cannot undo a later drag.
    if (this.pendingReorders === 0) await this.load();
  }

  private async assign(kind: 'workspaceIds' | 'sessionIds', id: string, folderId: string | null): Promise<void> {
    const copy = localKey(this.stateUser, this.stateProfile);
    this.commit(assignLocal(this.state(), kind, id, folderId));
    try {
      await firstValueFrom(this.api.assign({ folderId, [kind]: [id] }));
      if (copy === localKey(this.stateUser, this.stateProfile)) this.commit(confirmLocal(this.state(), kind, id, folderId));
    } catch {
      /* the decision stays pending and is sent again at the next load */
    }
  }

  assignWorkspace(workspaceId: string, folderId: string | null): Promise<void> {
    return this.assign('workspaceIds', workspaceId, folderId);
  }

  assignSession(sessionDbId: string, folderId: string | null): Promise<void> {
    return this.assign('sessionIds', sessionDbId, folderId);
  }
}
