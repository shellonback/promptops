import { SidebarFolder } from './sidebar-folder-api.service';
import { WorkspaceSummary } from '@/store/workspaces/workspace.state';

/**
 * Device-local, authoritative copy of the sidebar folders.
 *
 * The sidebar renders from this state only. The backend is a sync target: a
 * remote list can add folders, add members and move a member between folders,
 * but it can never take a member out of a folder or remove a folder — only an
 * action done on this device does that, whatever the server answers. Whatever the reason a response comes
 * back short (wrong scope, rows hidden server-side, a list loaded before the
 * app settled), projects stay where the user put them.
 */
export interface LocalFolderState {
  folders: SidebarFolder[];
  /** Local decisions not yet confirmed by the server: item id → folder id (null = no folder). */
  pendingWorkspaces: Record<string, string | null>;
  pendingSessions: Record<string, string | null>;
  /** Folders deleted here whose delete has not been confirmed by the server. */
  deletedFolders: string[];
  /** Last known shape of filed workspaces, to draw them when the workspace list lacks them. */
  workspaceHints: Record<string, WorkspaceSummary>;
  /** Last known name of filed sessions (dbId → name), to match a session that lost its dbId. */
  sessionNames: Record<string, string>;
}

export function emptyLocalState(): LocalFolderState {
  return { folders: [], pendingWorkspaces: {}, pendingSessions: {}, deletedFolders: [], workspaceHints: {}, sessionNames: {} };
}

export interface FolderAssignment {
  folderId: string | null;
  workspaceIds: string[];
  sessionIds: string[];
}

export interface MergeResult {
  state: LocalFolderState;
  /** Writes that bring the server back in line with this device. */
  push: FolderAssignment[];
  /** Deletes to send again. */
  redelete: string[];
  /** Local folders the remote list lacks: kept, only a delete done on this device removes them. */
  missing: string[];
}

type Kind = 'workspaceIds' | 'sessionIds';

function membership(folders: SidebarFolder[], kind: Kind): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of folders) for (const id of f[kind]) m.set(id, f.id);
  return m;
}

/** Merge a remote list into the local state. Pure: no I/O, no clock. */
export function mergeRemote(local: LocalFolderState, remote: SidebarFolder[]): MergeResult {
  const deleted = new Set(local.deletedFolders);
  const remoteIds = new Set(remote.map((f) => f.id));
  const redelete = remote.filter((f) => deleted.has(f.id)).map((f) => f.id);
  const missing = local.folders.filter((f) => !remoteIds.has(f.id)).map((f) => f.id);

  // Name, color and order come from the server; a folder the list lacks stays
  // exactly where it is on screen instead of jumping to the end.
  const ordered: SidebarFolder[] = remote.filter((f) => !deleted.has(f.id));
  local.folders.forEach((f, index) => {
    if (!remoteIds.has(f.id)) ordered.splice(Math.min(index, ordered.length), 0, f);
  });
  const folders = ordered.map((f) => ({ ...f, workspaceIds: [] as string[], sessionIds: [] as string[] }));
  const byId = new Map(folders.map((f) => [f.id, f]));

  const push = new Map<string | null, FolderAssignment>();
  const queue = (folderId: string | null, kind: Kind, id: string) => {
    let entry = push.get(folderId);
    if (!entry) push.set(folderId, (entry = { folderId, workspaceIds: [], sessionIds: [] }));
    entry[kind].push(id);
  };

  const mergeKind = (kind: Kind, pending: Record<string, string | null>): Record<string, string | null> => {
    const remoteMap = membership(remote, kind);
    const localMap = membership(local.folders, kind);
    const stillPending: Record<string, string | null> = {};
    const place = (id: string, folderId: string) => byId.get(folderId)?.[kind].push(id);

    for (const id of new Set([...remoteMap.keys(), ...localMap.keys(), ...Object.keys(pending)])) {
      const remoteFolder = remoteMap.get(id) ?? null;
      if (id in pending) {
        // A local decision wins until the server agrees with it.
        const want = pending[id] !== null && byId.has(pending[id]!) ? pending[id] : null;
        if (want) place(id, want);
        if (want !== remoteFolder) {
          stillPending[id] = want;
          queue(want, kind, id);
        }
        continue;
      }
      if (remoteFolder && byId.has(remoteFolder)) {
        place(id, remoteFolder); // new member, or moved from another device
        continue;
      }
      const localFolder = localMap.get(id);
      if (localFolder && byId.has(localFolder)) {
        place(id, localFolder); // the server lost it: keep it and write it back
        queue(localFolder, kind, id);
      }
    }
    return stillPending;
  };

  const pendingWorkspaces = mergeKind('workspaceIds', local.pendingWorkspaces);
  const pendingSessions = mergeKind('sessionIds', local.pendingSessions);

  return {
    state: { ...local, folders, pendingWorkspaces, pendingSessions, deletedFolders: redelete },
    push: [...push.values()],
    redelete,
    missing,
  };
}

/** Move one item to a folder (null = out of any folder) and record the decision as pending. */
export function assignLocal(
  state: LocalFolderState,
  kind: Kind,
  id: string,
  folderId: string | null,
): LocalFolderState {
  const target = folderId !== null && state.folders.some((f) => f.id === folderId) ? folderId : null;
  const folders = state.folders.map((f) => {
    const without = f[kind].filter((x) => x !== id);
    return { ...f, [kind]: f.id === target ? [...without, id] : without };
  });
  const key = kind === 'workspaceIds' ? 'pendingWorkspaces' : 'pendingSessions';
  return { ...state, folders, [key]: { ...state[key], [id]: target } };
}

/** The server confirmed a decision: drop it from pending if it is still the current one. */
export function confirmLocal(
  state: LocalFolderState,
  kind: Kind,
  id: string,
  folderId: string | null,
): LocalFolderState {
  const key = kind === 'workspaceIds' ? 'pendingWorkspaces' : 'pendingSessions';
  if (!(id in state[key]) || state[key][id] !== folderId) return state;
  const next = { ...state[key] };
  delete next[id];
  return { ...state, [key]: next };
}

/** Remove a folder locally; its members fall out of any folder. */
export function removeFolderLocal(state: LocalFolderState, folderId: string, confirmed: boolean): LocalFolderState {
  if (!state.folders.some((f) => f.id === folderId) && confirmed) {
    return { ...state, deletedFolders: state.deletedFolders.filter((id) => id !== folderId) };
  }
  const drop = (pending: Record<string, string | null>) =>
    Object.fromEntries(Object.entries(pending).filter(([, f]) => f !== folderId));
  return {
    ...state,
    folders: state.folders.filter((f) => f.id !== folderId),
    pendingWorkspaces: drop(state.pendingWorkspaces),
    pendingSessions: drop(state.pendingSessions),
    deletedFolders: confirmed
      ? state.deletedFolders.filter((id) => id !== folderId)
      : [...new Set([...state.deletedFolders, folderId])],
  };
}
