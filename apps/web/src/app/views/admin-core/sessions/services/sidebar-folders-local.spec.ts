import { SidebarFolder } from './sidebar-folder-api.service';
import { assignLocal, confirmLocal, emptyLocalState, mergeRemote, removeFolderLocal } from './sidebar-folders-local';

const folder = (id: string, workspaceIds: string[] = [], sessionIds: string[] = []): SidebarFolder =>
  ({ id, name: id, color: null, sortOrder: 0, workspaceIds, sessionIds });
const local = (folders: SidebarFolder[]) => ({ ...emptyLocalState(), folders });

describe('sidebar folders local state', () => {
  it('adopts the remote list when nothing is stored yet', () => {
    const r = mergeRemote(emptyLocalState(), [folder('f1', ['w1'], ['s1'])]);
    expect(r.state.folders).toEqual([folder('f1', ['w1'], ['s1'])]);
    expect(r.push).toEqual([]);
  });

  it('keeps members the remote list no longer reports and writes them back', () => {
    const r = mergeRemote(local([folder('f1', ['w1', 'w2'], ['s1'])]), [folder('f1')]);
    expect(r.state.folders[0].workspaceIds).toEqual(['w1', 'w2']);
    expect(r.state.folders[0].sessionIds).toEqual(['s1']);
    expect(r.push).toEqual([{ folderId: 'f1', workspaceIds: ['w1', 'w2'], sessionIds: ['s1'] }]);
  });

  it('keeps every folder when the remote list comes back empty', () => {
    const r = mergeRemote(local([folder('f1', ['w1']), folder('f2', [], ['s1'])]), []);
    expect(r.state.folders.map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(r.state.folders[0].workspaceIds).toEqual(['w1']);
    expect(r.missing).toEqual(['f1', 'f2']);
  });

  it('accepts new members and moves coming from the server', () => {
    const r = mergeRemote(local([folder('f1', ['w1']), folder('f2')]), [folder('f1'), folder('f2', ['w1', 'w9'])]);
    expect(r.state.folders[0].workspaceIds).toEqual([]);
    expect(r.state.folders[1].workspaceIds).toEqual(['w1', 'w9']);
    expect(r.push).toEqual([]);
  });

  it('a local unfile wins until the server agrees', () => {
    const unfiled = assignLocal(local([folder('f1', ['w1'])]), 'workspaceIds', 'w1', null);
    const stale = mergeRemote(unfiled, [folder('f1', ['w1'])]);
    expect(stale.state.folders[0].workspaceIds).toEqual([]);
    expect(stale.push).toEqual([{ folderId: null, workspaceIds: ['w1'], sessionIds: [] }]);
    const agreed = mergeRemote(stale.state, [folder('f1')]);
    expect(agreed.state.pendingWorkspaces).toEqual({});
    expect(agreed.push).toEqual([]);
  });

  it('a local move wins over a stale remote list, then clears once confirmed', () => {
    const moved = assignLocal(local([folder('f1', [], ['s1']), folder('f2')]), 'sessionIds', 's1', 'f2');
    const r = mergeRemote(moved, [folder('f1', [], ['s1']), folder('f2')]);
    expect(r.state.folders[1].sessionIds).toEqual(['s1']);
    expect(r.state.folders[0].sessionIds).toEqual([]);
    expect(confirmLocal(r.state, 'sessionIds', 's1', 'f2').pendingSessions).toEqual({});
  });

  it('a folder deleted here does not come back and is deleted again', () => {
    const gone = removeFolderLocal(local([folder('f1', ['w1'])]), 'f1', false);
    const r = mergeRemote(gone, [folder('f1', ['w1'])]);
    expect(r.state.folders).toEqual([]);
    expect(r.redelete).toEqual(['f1']);
    expect(removeFolderLocal(r.state, 'f1', true).deletedFolders).toEqual([]);
  });

  it('a folder the remote list lacks keeps its position', () => {
    const r = mergeRemote(local([folder('f1'), folder('f2', ['w1']), folder('f3')]), [folder('f1'), folder('f3')]);
    expect(r.state.folders.map((f) => f.id)).toEqual(['f1', 'f2', 'f3']);
    expect(r.state.folders[1].workspaceIds).toEqual(['w1']);
  });

  it('merging the same remote list twice changes nothing', () => {
    const remote = [folder('f1', ['w1'], ['s1']), folder('f2')];
    const once = mergeRemote(emptyLocalState(), remote).state;
    expect(mergeRemote(once, remote).state).toEqual(once);
  });
});
