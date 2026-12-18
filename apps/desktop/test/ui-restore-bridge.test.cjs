// The bridge brings the layout keys of the restore point back into
// localStorage when localStorage has lost some writes (process closed
// abruptly). The real function, extracted from the bridge, is tested here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bridge = fs.readFileSync(path.join(__dirname, '../src-tauri/src/promptops_bridge.js'), 'utf8');
const body = bridge.split('// <ui-restore-apply>')[1].split('// </ui-restore-apply>')[0];
const sandbox = {};
vm.runInNewContext(body + '\nthis.apply = applyUiRestoreStorage;', sandbox);
const apply = sandbox.apply;

function storage(initial = {}, { failOn } = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (failOn && k === failOn) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
  };
}
const point = (seq, entries) => ({ status: 'ok', point: { seq, storage: entries } });

test('file ahead of localStorage: keys are restored and the counter aligned', () => {
  const s = storage({ promptops_ui_restore_seq: '10', promptops_workspace_expanded: '{"w1":false}', unrelated: 'keep' });
  const n = apply(point(12, { promptops_workspace_expanded: '{"w1":true}', promptops_active_session_name: 'api' }), s);
  assert.equal(n, 2);
  assert.equal(s.getItem('promptops_workspace_expanded'), '{"w1":true}');
  assert.equal(s.getItem('promptops_active_session_name'), 'api');
  assert.equal(s.getItem('promptops_ui_restore_seq'), '12');
  assert.equal(s.getItem('unrelated'), 'keep');
});

test('normal restart (same counter): nothing is touched', () => {
  const s = storage({ promptops_ui_restore_seq: '12', promptops_workspace_expanded: '{"w1":false}' });
  assert.equal(apply(point(12, { promptops_workspace_expanded: '{"w1":true}' }), s), 0);
  assert.equal(s.getItem('promptops_workspace_expanded'), '{"w1":false}');
});

test('localStorage ahead of the file (failed file write): localStorage wins', () => {
  const s = storage({ promptops_ui_restore_seq: '20', promptops_folder_expanded: 'new' });
  assert.equal(apply(point(12, { promptops_folder_expanded: 'old' }), s), 0);
  assert.equal(s.getItem('promptops_folder_expanded'), 'new');
  assert.equal(s.getItem('promptops_ui_restore_seq'), '20');
});

test('wiped localStorage: everything comes back', () => {
  const s = storage();
  assert.equal(apply(point(3, { a: '1', b: '2' }), s), 2);
  assert.equal(s.getItem('promptops_ui_restore_seq'), '3');
});

test('keys present only in localStorage are never removed', () => {
  const s = storage({ promptops_layout_x: 'code' });
  apply(point(1, { promptops_layout_y: 'standard' }), s);
  assert.equal(s.getItem('promptops_layout_x'), 'code');
});

test('no point, missing storage, bad values, quota errors: never throws', () => {
  const s = storage();
  for (const boot of [null, undefined, {}, { status: 'missing', point: null }, { point: { seq: 5 } },
    { point: { seq: 5, storage: 'x' } }, { point: { seq: 'abc', storage: { a: '1' } } }]) {
    assert.equal(apply(boot, s), 0);
  }
  assert.equal(apply(point(2, { a: 1, b: null, c: 'ok' }), s), 1);
  assert.equal(s.getItem('a'), null);
  const full = storage({}, { failOn: 'big' });
  assert.equal(apply(point(4, { big: 'x', small: 'y' }), full), 1);
  assert.equal(full.getItem('small'), 'y');
  assert.equal(apply(point(9, { a: '1' }), { getItem() { throw new Error('denied'); }, setItem() {} }), 0);
});

test('500 sessions worth of keys are restored in one pass', () => {
  const entries = {};
  for (let i = 0; i < 500; i++) entries['promptops_layout_db-' + i] = 'code';
  const s = storage();
  assert.equal(apply(point(1, entries), s), 500);
});
