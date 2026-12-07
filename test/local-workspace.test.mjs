import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalWorkspaceClient } from '../dist/local-workspace.js';
import { initialWorkspace } from '../dist/workspace.js';
import * as bossClient from '../dist/boss/client.js';
import { bossApplicationId, bossFactId, bossFactType } from '../dist/source-identity.js';
import { bossWaitingItems } from '../dist/source-ledger.js';
import { reconcileBossIgnoreSelection, syncBossIgnoreControls } from '../dist/settings-view.js';

const copy = (value) => structuredClone(value);
const response = (value, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => copy(value),
});

function fixture({
  initial = initialWorkspace(),
  cached = initialWorkspace(),
  hostname = '127.0.0.1',
  custom,
  brokenCache = false,
  beforeCacheWrite,
  authorityValue = '',
  storageVersion = 1,
  makeId,
} = {}) {
  let workspace = copy(initial),
    revision = initial ? 1 : 0,
    cache = copy(cached),
    cacheWrites = 0,
    offline = 0,
    reconnected = 0,
    cacheFailures = 0;
  const metadata = new Map(),
    calls = [];
  if (authorityValue) metadata.set('job-tracker-local-authority-v1', authorityValue);
  const envelope = () => ({
    protocolVersion: 1,
    storageVersion,
    workspaceId: '00000000-0000-4000-8000-000000000001',
    revision,
    hash: workspace ? 'a'.repeat(64) : '',
    workspace: copy(workspace),
  });
  const publish = (next) => {
    workspace = copy(next.workspace);
    revision = next.revision;
    return envelope();
  };
  const fetcher = async (path, options = {}) => {
    const call = { path, ...options, parsed: options.body ? JSON.parse(options.body) : undefined };
    calls.push(call);
    if (call.method === 'POST') assert.equal(options.headers['X-Job-Tracker-Protocol'], '1');
    if (custom) {
      const result = await custom(call, { envelope, publish, calls });
      if (result !== undefined) return result;
    }
    if (path === './__local/session')
      return response({ localWorkspaceEnabled: true, session: 'f'.repeat(64) });
    if (path === './__local/workspace') return response(envelope());
    if (path === './__local/workspace/commands') {
      assert.fail(`No synthetic response configured for command: ${call.parsed.type}`);
    }
    throw new Error('Unexpected synthetic endpoint');
  };
  const client = createLocalWorkspaceClient({
    fetcher,
    hostname,
    makeId,
    authorityStorage: {
      getItem: (key) => metadata.get(key) || null,
      setItem: (key, value) => metadata.set(key, value),
    },
    readCache: async () => copy(cache),
    writeCache: async (next) => {
      cacheWrites++;
      if (beforeCacheWrite) await beforeCacheWrite(next);
      if (brokenCache) throw new Error('quota');
      cache = copy(next);
    },
    onOffline: () => offline++,
    onReconnect: () => reconnected++,
    onCacheFailure: () => cacheFailures++,
  });
  return {
    client,
    calls,
    metadata,
    envelope,
    get cache() {
      return cache;
    },
    get offline() {
      return offline;
    },
    get reconnected() {
      return reconnected;
    },
    get cacheFailures() {
      return cacheFailures;
    },
    get cacheWrites() {
      return cacheWrites;
    },
    replaceCache(next) {
      cache = copy(next);
    },
  };
}

function populatedWorkspace() {
  const value = initialWorkspace();
  value.data.opportunities.push({
    id: 'migration-job',
    company: '合成迁移公司',
    role: '合成迁移岗位',
    stage: '已触达',
  });
  return value;
}

test('已绑定的首屏在缓存写完前显示，后续读取等待缓存结果再核对版本', async (t) => {
  for (const failFirstWrite of [false, true]) {
    await t.test(failFirstWrite ? '缓存失败后重取' : '缓存成功后条件读取', async () => {
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const initial = populatedWorkspace();
      let firstWrite = true;
      const tag = '"first"';
      const f = fixture({
        initial,
        authorityValue: JSON.stringify({ workspaceId: '00000000-0000-4000-8000-000000000001' }),
        async beforeCacheWrite() {
          if (!firstWrite) return;
          firstWrite = false;
          started.resolve();
          await finish.promise;
          if (failFirstWrite) throw new Error('quota');
        },
        custom(call, { envelope }) {
          if (call.path !== './__local/workspace') return;
          const unchanged = call.headers['If-None-Match'] === tag;
          return {
            ...response(envelope(), unchanged ? 304 : 200),
            headers: new Headers({ ETag: tag }),
          };
        },
      });
      const loading = f.client.readForDisplay();
      assert.equal(loading, f.client.readForDisplay());
      await started.promise;
      let next;
      try {
        const visible = await Promise.race([
          loading,
          new Promise((resolve) => setImmediate(() => resolve(null))),
        ]);
        assert.deepEqual(visible, initial);
        assert.ok(Object.isFrozen(visible.data.opportunities[0]));
        assert.deepEqual(f.cache, initialWorkspace());
        const requestCount = f.calls.length;
        next = f.client.readForReview();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(f.calls.length, requestCount);
      } finally {
        finish.resolve();
      }
      assert.deepEqual((await next).state, initial);
      assert.equal(f.calls.at(-1).headers['If-None-Match'], failFirstWrite ? undefined : tag);
      assert.equal(f.cacheFailures, failFirstWrite ? 1 : 0);
      assert.deepEqual(f.cache, initial);
    });
  }
});

test('首次绑定仍等待缓存初始化，显示时保留已核对的浏览器记录', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const initial = populatedWorkspace();
  const f = fixture({
    initial,
    cached: initial,
    async beforeCacheWrite() {
      started.resolve();
      await finish.promise;
    },
  });
  const display = f.client.readForDisplay();
  await started.promise;
  try {
    assert.equal(
      await Promise.race([
        display,
        new Promise((resolve) => setImmediate(() => resolve('still loading'))),
      ]),
      'still loading',
    );
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await display, f.cache);
});

test('并发显示读取共用同一请求，未变版本复用只读工作区，更新后替换', async () => {
  let changed = false;
  let reads = 0;
  const f = fixture({
    custom(call, { envelope }) {
      if (call.path !== './__local/workspace') return;
      reads++;
      const snapshot = envelope();
      if (changed) {
        snapshot.revision++;
        snapshot.workspace.lastSync = '2026-12-01T00:00:00.000Z';
      }
      const tag = changed ? '"updated"' : '"initial"';
      const unchanged = call.headers['If-None-Match'] === tag;
      return {
        ...response(snapshot, unchanged ? 304 : 200),
        headers: new Headers({ ETag: tag }),
        ...(unchanged ? { json: () => assert.fail('304 不能读取正文') } : {}),
      };
    },
  });
  const [first, same] = await Promise.all([f.client.readForDisplay(), f.client.readForDisplay()]);
  assert.equal(first, same);
  assert.equal(reads, 1);
  assert.throws(() => first.data.opportunities.push({ id: 'invalid' }), TypeError);
  assert.equal(await f.client.readForDisplay(), first);
  assert.equal(reads, 2);
  assert.equal(f.cacheWrites, 1);
  changed = true;
  const next = await f.client.readForDisplay();
  assert.notEqual(next, first);
  assert.equal(next.lastSync, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(f.cache, next);
  assert.equal(f.cacheWrites, 2);
  assert.deepEqual(await f.client.readForReview(), {
    state: next,
    revision: 2,
    workspaceId: f.envelope().workspaceId,
  });
  assert.equal(f.calls.at(-1).headers['If-None-Match'], '"updated"');
});

test('本机会话更新时仍按工作区版本检查显示快照', async () => {
  let session = '1'.repeat(64);
  let target = { owner: 'synthetic', repo: 'example', path: 'data.json' };
  const initial = { ...initialWorkspace(), config: target };
  const tag = '"unchanged"';
  const f = fixture({
    initial,
    cached: initial,
    custom(call, { envelope }) {
      if (call.path === './__local/session')
        return response({ localWorkspaceEnabled: true, enabled: true, session, target });
      if (call.headers['X-Job-Tracker-Session'] !== session) return response({}, 403);
      const same = call.headers['If-None-Match'] === tag;
      return {
        ...response(same ? null : envelope(), same ? 304 : 200),
        headers: new Headers({ ETag: tag }),
      };
    },
  });
  const first = await f.client.readForDisplay();
  assert.deepEqual(f.client.getSshConnection(), { session, target });
  assert.deepEqual(first.config, target);
  assert.deepEqual(f.client.status(), { local: true, offline: false });
  assert.equal(f.calls.filter((call) => call.path === './__local/session').length, 1);
  session = '2'.repeat(64);
  target = { ...target, repo: 'second-example' };
  assert.strictEqual(await f.client.readForDisplay(), first);
  assert.deepEqual(f.client.getSshConnection(), { session, target });
  assert.notDeepEqual(first.config, target);
  assert.equal(f.calls.filter((call) => call.path === './__local/session').length, 2);
  assert.equal(f.cacheWrites, 1);
});

test('仅提供 SSH 的旧服务可用于静态工作区，已绑定但失联的工作区保留只读缓存', async () => {
  const target = { owner: 'synthetic', repo: 'example', path: 'data.json' };
  const session = 'e'.repeat(64);
  const custom = () => response({ enabled: true, target, session });
  const legacy = fixture({ custom });
  assert.equal(await legacy.client.readForDisplay(), null);
  assert.deepEqual(legacy.client.getSshConnection(), { target, session });
  const bound = fixture({ custom, authorityValue: '1' });
  await bound.client.readForDisplay();
  assert.deepEqual(bound.client.status(), { local: true, offline: true });
  assert.equal(bound.client.getSshConnection(), null);
  const unconfigured = fixture();
  await unconfigured.client.readForDisplay();
  assert.equal(unconfigured.client.getSshConnection(), null);
});

test('写命令前后的两个显示读取分别看到提交前后的正式版本', async () => {
  const next = populatedWorkspace();
  const f = fixture({
    custom(call, { publish }) {
      if (call.method === 'POST') return response(publish({ workspace: next, revision: 2 }));
    },
  });
  const before = f.client.readForDisplay();
  const save = f.client.editData(() => next.data);
  const after = f.client.readForDisplay();
  assert.equal((await before).data.opportunities.length, 0);
  await save;
  assert.deepEqual((await after).data.opportunities, next.data.opportunities);
});

test('显示读取在缓存写失败和旧服务缺少 ETag 时继续取得完整版本', async () => {
  for (const brokenCache of [true, false]) {
    const value = fixture({
      brokenCache,
      custom(call, { envelope }) {
        if (call.path !== './__local/workspace') return;
        assert.equal(call.headers['If-None-Match'], undefined);
        const result = response(envelope());
        if (brokenCache) result.headers = new Headers({ ETag: '"v1"' });
        return result;
      },
    });
    const first = await value.client.readForDisplay();
    const second = await value.client.readForDisplay();
    assert.equal(first, second);
    assert.equal(value.cacheWrites, 2);
    assert.equal(value.cacheFailures, brokenCache ? 2 : 0);
  }
});

test('显示读取离线回退并标记状态，恢复连接后只复用当前权威身份', async () => {
  let unavailable = false;
  const f = fixture({
    custom(call, { envelope }) {
      if (call.path !== './__local/workspace') return;
      if (unavailable) throw new TypeError('network unavailable');
      const same = call.headers['If-None-Match'] === '"v1"';
      return { ...response(envelope(), same ? 304 : 200), headers: new Headers({ ETag: '"v1"' }) };
    },
  });
  const first = await f.client.readForDisplay();
  unavailable = true;
  assert.equal(await f.client.readForDisplay(), first);
  assert.equal(f.client.status().offline, true);
  assert.equal(f.offline, 1);
  unavailable = false;
  assert.equal(await f.client.readForDisplay(), first);
  assert.equal(f.client.status().offline, false);
  assert.equal(f.reconnected, 1, '304 恢复后须通知页头重新启用同步');
  assert.equal(await f.client.readForDisplay(), first);
  assert.equal(f.reconnected, 1);
  unavailable = true;
  f.replaceCache(populatedWorkspace());
  const otherCachedState = await f.client.readForDisplay();
  assert.notEqual(otherCachedState, first);
  assert.equal(await f.client.readForDisplay(), otherCachedState);
  unavailable = false;
  assert.deepEqual(await f.client.readForDisplay(), first);
  assert.equal(f.calls.at(-1).headers['If-None-Match'], undefined);
  f.metadata.set('job-tracker-local-authority-v1', JSON.stringify({ workspaceId: 'other' }));
  await assert.rejects(f.client.readForDisplay(), { code: 'LOCAL_WORKSPACE_AUTHORITY_MISMATCH' });
  assert.equal(f.calls.at(-1).headers['If-None-Match'], undefined);
});

test('客户端接受存储版本2，读写继续使用协议1并缓存正式结果', async () => {
  const committed = initialWorkspace();
  committed.generation = 1;
  committed.data.opportunities = [
    { id: 'catalog-job', company: '合成目录公司', role: '合成目录岗位', stage: '已触达' },
  ];
  const value = fixture({
    storageVersion: 2,
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  assert.deepEqual(await value.client.read(), initialWorkspace());
  const saved = await value.client.editData((data) => {
    data.opportunities.push({
      id: 'catalog-job',
      company: '合成目录公司',
      role: '合成目录岗位',
      stage: '已触达',
    });
    return data;
  });
  assert.deepEqual(saved, committed);
  assert.deepEqual(value.cache, committed);
  assert.equal(value.envelope().storageVersion, 2);
  assert.equal(value.envelope().revision, 2);
  const command = value.calls.find((call) => call.method === 'POST');
  assert.equal(command.headers['X-Job-Tracker-Protocol'], '1');
  assert.equal(command.parsed.expectedRevision, 1);
  assert.deepEqual(command.parsed.payload.changes, [
    { group: 'opportunities', record: committed.data.opportunities[0] },
  ]);
});

test('首次迁移需要显式操作，重复初始化只读取服务且不覆盖正式数据', async () => {
  const committed = populatedWorkspace();
  const value = fixture({
    initial: null,
    cached: populatedWorkspace(),
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 1 })) : undefined,
  });
  await assert.rejects(value.client.read(), { code: 'LOCAL_WORKSPACE_IMPORT_REQUIRED' });
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(value.metadata.size, 0);
  await assert.rejects(value.client.importCurrent(), {
    code: 'LOCAL_WORKSPACE_MIGRATION_PREFLIGHT_REQUIRED',
  });
  const prepared = await value.client.prepareImport([]);
  assert.equal(prepared.summary.opportunities, 1);
  assert.match(prepared.sha256, /^[a-f0-9]{64}$/);
  assert.equal(prepared.backup.backupVersion, 2);
  assert.deepEqual(prepared.backup.drafts, []);
  await value.client.importCurrent(prepared, []);
  await value.client.importCurrent();
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 1);
  const command = value.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.expectedRevision, 0);
  assert.equal(command.type, 'import_workspace');
  assert.deepEqual(command.payload.workspace, committed);
  assert.deepEqual(value.cache, committed);
  assert.equal(
    value.metadata.get('job-tracker-local-authority-v1'),
    JSON.stringify({ workspaceId: '00000000-0000-4000-8000-000000000001' }),
  );
});

test('已有服务不会静默覆盖另一浏览器缓存，完整备份后才能明确切换', async () => {
  const formal = populatedWorkspace(),
    local = populatedWorkspace();
  formal.data.opportunities[0].company = '服务正式公司';
  local.data.opportunities[0].company = '另一浏览器未同步公司';
  const value = fixture({ initial: formal, cached: local });

  await assert.rejects(value.client.read(), {
    code: 'LOCAL_WORKSPACE_BROWSER_DATA_UNMIGRATED',
  });
  assert.equal(value.cache.data.opportunities[0].company, '另一浏览器未同步公司');
  assert.equal(value.metadata.size, 0);

  const prepared = await value.client.prepareImport([]);
  assert.equal(prepared.backup.workspace.data.opportunities[0].company, '另一浏览器未同步公司');
  const adopted = await value.client.importCurrent(prepared, []);
  assert.equal(adopted.data.opportunities[0].company, '服务正式公司');
  assert.equal(value.cache.data.opportunities[0].company, '服务正式公司');
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 0);
});

test('旧版无工作区身份标记不能跳过差异核对或静默覆盖缓存', async () => {
  const formal = populatedWorkspace(),
    local = populatedWorkspace();
  formal.data.opportunities[0].company = '服务正式公司';
  local.data.opportunities[0].company = '旧标记浏览器公司';
  const value = fixture({ initial: formal, cached: local, authorityValue: '1' });
  await assert.rejects(value.client.read(), {
    code: 'LOCAL_WORKSPACE_BROWSER_DATA_UNMIGRATED',
  });
  assert.equal(value.cache.data.opportunities[0].company, '旧标记浏览器公司');
  assert.equal(value.metadata.get('job-tracker-local-authority-v1'), '1');
});

test('并发初始化的409不能把另一来源误报为本次迁移成功', async () => {
  const local = populatedWorkspace(),
    value = fixture({
      initial: null,
      cached: local,
      custom: (call) =>
        call.method === 'POST'
          ? response({ message: 'already initialized', code: 'WORKSPACE_ALREADY_INITIALIZED' }, 409)
          : undefined,
    }),
    prepared = await value.client.prepareImport([]);

  await assert.rejects(value.client.importCurrent(prepared, []), {
    code: 'WORKSPACE_ALREADY_INITIALIZED',
  });
  assert.equal(value.cache.data.opportunities[0].company, '合成迁移公司');
  assert.equal(value.metadata.size, 0);
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 1);
});

test('错误或空浏览器不能创建正式工作区，备份后的记录和草稿变化要求重新核对', async () => {
  const missing = fixture({ initial: null, cached: null });
  await assert.rejects(missing.client.prepareImport([]), {
    code: 'LOCAL_WORKSPACE_SOURCE_MISSING',
  });
  const empty = fixture({ initial: null, cached: initialWorkspace() });
  await assert.rejects(empty.client.prepareImport([]), {
    code: 'LOCAL_WORKSPACE_SOURCE_EMPTY',
  });

  const changedDrafts = fixture({ initial: null, cached: populatedWorkspace() }),
    prepared = await changedDrafts.client.prepareImport([]);
  await assert.rejects(
    changedDrafts.client.importCurrent(prepared, [
      {
        id: '00000000-0000-4000-8000-000000000002',
        revision: '00000000-0000-4000-8000-000000000003',
        kind: 'editor',
        opportunityId: '',
        values: { company: '尚未提交' },
        updatedAt: '2026-09-22T00:00:00.000Z',
      },
    ]),
    { code: 'LOCAL_WORKSPACE_MIGRATION_DRAFTS_CHANGED' },
  );
  assert.equal(changedDrafts.calls.filter((call) => call.method === 'POST').length, 0);

  const changedSource = fixture({ initial: null, cached: populatedWorkspace() }),
    sourcePrepared = await changedSource.client.prepareImport([]),
    replacement = populatedWorkspace();
  replacement.data.opportunities[0].notes = '备份后变化';
  changedSource.replaceCache(replacement);
  await assert.rejects(changedSource.client.importCurrent(sourcePrepared, []), {
    code: 'LOCAL_WORKSPACE_MIGRATION_SOURCE_CHANGED',
  });
  assert.equal(changedSource.calls.filter((call) => call.method === 'POST').length, 0);
});

test('迁移预检的内部原件不受调用方修改，提交仍使用备份时的原工作区', async () => {
  const original = populatedWorkspace(),
    value = fixture({
      initial: null,
      cached: original,
      custom: (call, { publish }) =>
        call.method === 'POST'
          ? response(publish({ workspace: original, revision: 1 }))
          : undefined,
    }),
    prepared = await value.client.prepareImport([]);
  prepared.backup.workspace.data.opportunities[0].company = '伪造公司';
  prepared.summary.formalRecords = 999;
  await value.client.importCurrent(prepared, []);
  const command = value.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.expectedRevision, 0);
  assert.equal(command.type, 'import_workspace');
  assert.equal(command.payload.workspace.data.opportunities[0].company, '合成迁移公司');
  assert.deepEqual(command.payload.workspace, original);
  assert.deepEqual(value.cache, original);
});

test('每次修改从服务最新版本计算，提交后仅将已确认结果缓存', async () => {
  const committed = initialWorkspace();
  committed.generation = 1;
  committed.data.opportunities = [
    { id: 'job-1', company: '合成公司', role: '合成岗位', stage: '已触达' },
  ];
  const value = fixture({
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  const saved = await value.client.editData((data) => {
    data.opportunities.push({
      id: 'job-1',
      company: '合成公司',
      role: '合成岗位',
      stage: '已触达',
    });
    return data;
  });
  assert.deepEqual(saved, committed);
  assert.deepEqual(value.cache, committed);
  const command = value.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.type, 'edit_data');
  assert.equal(command.expectedRevision, 1);
  assert.equal(Object.hasOwn(command.payload, 'workspace'), false);
  assert.deepEqual(command.payload.changes, [
    { group: 'opportunities', record: committed.data.opportunities[0] },
  ]);
  assert.equal((await value.client.read()).generation, 1);
});

test('409刷新缓存但不重新执行变换、不盲目覆盖服务更新', async () => {
  let mutations = 0;
  const value = fixture({
    custom: (call) =>
      call.method === 'POST'
        ? response({ message: 'conflict', code: 'WORKSPACE_REVISION_CONFLICT' }, 409)
        : undefined,
  });
  await assert.rejects(
    value.client.editData((data) => {
      mutations++;
      data.opportunities.push({
        id: 'job-1',
        company: '合成公司',
        role: '合成岗位',
        stage: '已触达',
      });
      return data;
    }),
    { code: 'WORKSPACE_REVISION_CONFLICT' },
  );
  assert.equal(mutations, 1);
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(value.calls.filter((call) => call.path === './__local/workspace').length, 2);
  assert.equal(value.cache.generation, 0);
});

test('本机客户端拒绝通用整库覆盖及通过业务编辑伪造来源账本', async () => {
  const value = fixture();
  await assert.rejects(
    value.client.update(() => initialWorkspace()),
    {
      code: 'LOCAL_WORKSPACE_COMMAND_REQUIRED',
    },
  );
  await assert.rejects(
    value.client.editData((data) => {
      data.sourceEvents.push({ id: 'forged' });
      return data;
    }),
  );
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 0);
});

test('冲突期间仍提交独立岗位编辑命令，并采用服务返回结果', async () => {
  const workspace = initialWorkspace(),
    conflicted = {
      id: 'conflicted-job',
      company: '冲突公司',
      role: '冲突岗位',
      stage: '已触达',
    },
    independent = {
      id: 'independent-job',
      company: '独立公司',
      role: '独立岗位',
      stage: '已触达',
    };
  workspace.data.opportunities = [copy(conflicted), copy(independent)];
  workspace.base.opportunities = [copy(conflicted), copy(independent)];
  workspace.pending = {
    data: copy(workspace.data),
    remote: {
      ...copy(workspace.data),
      opportunities: [{ ...copy(conflicted), notes: '云端冲突' }, copy(independent)],
    },
    conflicts: [
      {
        key: 'opportunities:conflicted-job',
        group: 'opportunities',
        id: 'conflicted-job',
        base: copy(conflicted),
        local: { ...copy(conflicted), notes: '本机冲突' },
        remote: { ...copy(conflicted), notes: '云端冲突' },
      },
    ],
    generation: 0,
  };
  const committed = copy(workspace);
  committed.data.opportunities[1].notes = '独立编辑';
  committed.generation = 1;
  committed.pending.generation = 1;
  const value = fixture({
    initial: workspace,
    cached: workspace,
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  const saved = await value.client.editData((data) => {
    data.opportunities.find((row) => row.id === independent.id).notes = '独立编辑';
    return data;
  });
  assert.deepEqual(saved, committed);
  assert.deepEqual(value.cache, committed);
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 1);
  const command = value.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.expectedRevision, 1);
  assert.equal(command.type, 'edit_data');
  assert.deepEqual(command.payload.changes, [
    { group: 'opportunities', record: { ...independent, notes: '独立编辑' } },
  ]);
});

test('本机同步命令只提交服务签发的事务标识，不回传整库或云端数据', async () => {
  const transactionId = 'sync-00000000-0000-4000-8000-000000000001';
  const value = fixture({
    custom: (call, { envelope }) => (call.method === 'POST' ? response(envelope()) : undefined),
  });
  await value.client.acknowledgeSync(transactionId);
  await value.client.stageSyncConflict(transactionId, 0);
  const commands = value.calls.filter((call) => call.method === 'POST').map((call) => call.parsed);
  assert.deepEqual(commands[0].payload, { syncTransactionId: transactionId });
  assert.deepEqual(commands[1].payload, { syncTransactionId: transactionId, generation: 0 });
  assert.equal(JSON.stringify(commands).includes('uploaded'), false);
  assert.equal(JSON.stringify(commands).includes('captured'), false);
  assert.equal(JSON.stringify(commands).includes('remote'), false);
});

test('响应丢失只重发同一命令ID，旧幂等响应后重新读最新正式版本', async () => {
  let posts = 0;
  const value = fixture({
    custom: (call, { envelope }) => {
      if (call.method !== 'POST') return;
      posts++;
      if (posts === 1) throw new TypeError('synthetic network interruption');
      return response({ ...envelope(), replayed: true, commandId: call.parsed.commandId });
    },
  });
  await value.client.editData((data) => {
    data.opportunities.push({
      id: 'job-1',
      company: '合成公司',
      role: '合成岗位',
      stage: '已触达',
    });
    return data;
  });
  const requests = value.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(requests[0].parsed, requests[1].parsed);
  assert.equal(value.calls.at(-1).path, './__local/workspace');
});

test('本机服务中断只读验证缓存，正式写入不降级到IndexedDB', async () => {
  let unavailable = false;
  const value = fixture({
    custom: () => {
      if (unavailable) throw new TypeError('offline');
    },
  });
  await value.client.read();
  unavailable = true;
  assert.deepEqual(await value.client.read(), value.cache);
  assert.equal(value.client.status().offline, true);
  let changed = false;
  await assert.rejects(
    value.client.editData((data) => {
      changed = true;
      return data;
    }),
    { code: 'LOCAL_WORKSPACE_UNAVAILABLE' },
  );
  assert.equal(changed, false);
  assert.equal(value.offline, 1);
});

test('服务提交成功后的浏览器缓存失败不伪装成提交失败', async () => {
  const committed = initialWorkspace();
  committed.generation = 1;
  committed.data.opportunities = [
    { id: 'job-1', company: '合成公司', role: '合成岗位', stage: '已触达' },
  ];
  const value = fixture({
    brokenCache: true,
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  const saved = await value.client.editData((data) => {
    data.opportunities.push({
      id: 'job-1',
      company: '合成公司',
      role: '合成岗位',
      stage: '已触达',
    });
    return data;
  });
  assert.deepEqual(saved, committed);
  const command = value.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.expectedRevision, 1);
  assert.equal(command.type, 'edit_data');
  assert.deepEqual(command.payload.changes, [
    { group: 'opportunities', record: committed.data.opportunities[0] },
  ]);
  assert.ok(value.cacheFailures > 0);
});

test('未来服务协议拒绝正式读写；静态域不访问本机服务', async () => {
  const invalid = fixture({
    custom: (call, { envelope }) =>
      call.path === './__local/workspace'
        ? response({ ...envelope(), protocolVersion: 2 })
        : undefined,
  });
  await assert.rejects(invalid.client.read(), { code: 'LOCAL_WORKSPACE_PROTOCOL' });
  const website = fixture({ hostname: 'example.com' });
  assert.equal(await website.client.read(), null);
  assert.equal(await website.client.update((value) => value), null);
  assert.equal(website.calls.length, 0);
});

test('未知存储版本拒绝读取和修改，不覆盖缓存或退回静态写入', async () => {
  const cached = populatedWorkspace();
  const value = fixture({ storageVersion: 3, cached });
  await assert.rejects(value.client.read(), { code: 'LOCAL_WORKSPACE_PROTOCOL' });
  let transformed = false;
  await assert.rejects(
    value.client.editData((data) => {
      transformed = true;
      return data;
    }),
    { code: 'LOCAL_WORKSPACE_PROTOCOL' },
  );
  assert.equal(transformed, false);
  assert.deepEqual(value.cache, cached);
  assert.equal(value.calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(value.client.mode(), 'local');
});

test('忽略命令绑定已核对版本，丢失回复重用同一请求，不盲目跟随新版本', async () => {
  let posts = 0;
  const f = fixture({
    custom: async (call, { envelope }) => {
      if (call.path !== './__local/workspace/commands') return;
      assert.equal(call.parsed.type, 'ignore_boss_observations');
      posts++;
      if (posts === 1) throw new Error('synthetic lost reply');
      return response(envelope());
    },
  });
  await f.client.read();
  await assert.rejects(f.client.ignoreBossObservations(['synthetic-id'], 0), {
    code: 'WORKSPACE_REVISION_CONFLICT',
  });
  assert.equal(posts, 0);
  await f.client.ignoreBossObservations(['synthetic-id'], 1);
  const commands = f.calls.filter((call) => call.path === './__local/workspace/commands');
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0].parsed, commands[1].parsed);
});

function waitingBossWorkspace() {
  const state = initialWorkspace();
  const stamp = '2026-10-20T08:00:00.000Z';
  const accountNamespace = `boss-geek:${'a'.repeat(64)}`;
  state.data.sourceBindings.push({
    id: `boss-account-${'a'.repeat(64)}`,
    kind: 'account',
    platform: 'boss',
    accountNamespace,
    workspaceSourceId: '00000000-0000-4000-8000-000000000001',
    createdAt: stamp,
  });
  const event = {
    id: `boss-event-${'b'.repeat(64)}`,
    batchId: `boss-batch-${'c'.repeat(64)}`,
    platform: 'boss',
    accountNamespace,
    conversationKey: 'd'.repeat(64),
    friendId: 'synthetic-friend',
    friendSource: 'synthetic-source',
    uniqueId: 'synthetic-friend-synthetic-source',
    eventType: 'conversation_observed',
    messageId: 'synthetic-message',
    messageDirection: 'unknown',
    receiptStatus: 'unknown',
    receiptSource: '',
    summary: '合成待核对观察',
    company: '合成旧公司',
    jobName: '合成旧岗位',
    nameSource: 'loaded_jobName',
    linkConfirmation: 'unverified',
    observedAt: stamp,
    appliedAtSource: '',
    sourceSnapshot: `synthetic.json#sha256:${'e'.repeat(64)}`,
    sourceSequence: '1',
    status: 'review',
    importPolicy: 'boss-manual-check-v1',
    createdAt: stamp,
  };
  event.factId = bossFactId(event);
  state.data.sourceEvents.push(event);
  state.data.sourceFacts.push({
    id: event.factId,
    platform: 'boss',
    accountNamespace,
    conversationKey: event.conversationKey,
    messageId: event.messageId,
    factType: 'message_observed',
    observedAt: stamp,
    createdAt: stamp,
  });
  state.data.sourceApplications.push({
    id: bossApplicationId(event.factId),
    factId: event.factId,
    ruleVersion: 'boss-application-v17',
    action: 'link',
    status: 'waiting',
    reason: 'missing_job_details',
    updatedAt: stamp,
  });
  return state;
}

function addBossObservation(state, { messageId, receiptStatus = 'unknown', status = 'waiting' }) {
  const event = {
    ...copy(state.data.sourceEvents[0]),
    id: `boss-event-${String(state.data.sourceEvents.length).repeat(64)}`,
    messageId,
    receiptStatus,
    messageDirection: receiptStatus === 'unknown' ? 'unknown' : 'outbound',
    receiptSource: receiptStatus === 'unknown' ? '' : 'list_receipt_label',
  };
  event.factId = bossFactId(event);
  const fact = {
    ...copy(state.data.sourceFacts[0]),
    id: event.factId,
    messageId,
    factType: bossFactType(event),
  };
  const application = {
    ...copy(state.data.sourceApplications[0]),
    id: bossApplicationId(fact.id),
    factId: fact.id,
    status,
    reason: status === 'review' ? 'attribution_message_multiple_jobs' : 'missing_job_details',
  };
  state.data.sourceEvents.push(event);
  state.data.sourceFacts.push(fact);
  state.data.sourceApplications.push(application);
  return application.id;
}

test('忽略已显示的等待项在确认前及提交前各核对正式版本，未变时跳过全文和缓存重写', async () => {
  const state = waitingBossWorkspace();
  const applicationId = state.data.sourceApplications[0].id;
  const tag = '"waiting-revision"';
  const reads = [];
  const f = fixture({
    initial: state,
    cached: state,
    custom(call, { envelope, publish }) {
      if (call.path === './__local/workspace') {
        const status = call.headers['If-None-Match'] === tag ? 304 : 200;
        reads.push(status);
        return {
          ...response(status === 200 ? envelope() : null, status),
          headers: new Headers({ ETag: tag }),
        };
      }
      if (call.method === 'POST') {
        assert.equal(call.parsed.type, 'ignore_boss_observations');
        assert.equal(call.parsed.expectedRevision, 1);
        const saved = copy(state);
        Object.assign(saved.data.sourceApplications[0], {
          status: 'protected',
          reason: 'user_ignored_unresolved_observation',
        });
        return response(publish({ workspace: saved, revision: 2 }));
      }
    },
  });
  await f.client.readForDisplay();
  const result = await bossClient.reviewAndIgnoreBossObservations({
    applicationIds: [applicationId],
    readWorkspaceForReview: f.client.readForReview,
    confirm: ({ revision }) => revision === 1,
    ignoreObservations: f.client.ignoreBossObservations,
  });
  assert.deepEqual(reads, [200, 304, 304]);
  assert.equal(f.cacheWrites, 2);
  assert.equal(result.ignored, 1);
  assert.deepEqual(bossWaitingItems(f.cache.data), []);
});

test('忽略回包立即交付只读结果，后续读取等待缓存事务并独立报告失败', async (t) => {
  for (const cacheFails of [false, true]) {
    await t.test(cacheFails ? '缓存失败' : '缓存成功', async () => {
      const original = waitingBossWorkspace();
      const saved = copy(original);
      saved.generation++;
      Object.assign(saved.data.sourceApplications[0], {
        status: 'protected',
        reason: 'user_ignored_unresolved_observation',
      });
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const f = fixture({
        initial: original,
        cached: original,
        async beforeCacheWrite(next) {
          if (next.generation !== saved.generation) return;
          started.resolve();
          await finish.promise;
          if (cacheFails) throw new Error('quota');
        },
        custom(call, { publish }) {
          if (call.method === 'POST') return response(publish({ workspace: saved, revision: 2 }));
        },
      });
      const result = f.client.ignoreBossObservations([original.data.sourceApplications[0].id], 1);
      await started.promise;
      // A follow-up display read must remain behind the in-flight cache write.
      const reads = f.calls.length;
      const next = f.client.readForDisplay();
      try {
        const visible = await Promise.race([
          result,
          new Promise((resolve) => setImmediate(() => resolve(null))),
        ]);
        assert.deepEqual(visible, saved);
        assert.ok(Object.isFrozen(visible.data.sourceApplications[0]));
        assert.equal(f.calls.length, reads);
        assert.deepEqual(f.cache, original);
        assert.equal(f.cacheFailures, 0);
      } finally {
        finish.resolve();
        await next;
      }
      assert.deepEqual(await result, saved);
      assert.deepEqual(f.cache, cacheFails ? original : saved);
      assert.equal(f.cacheFailures, cacheFails ? 2 : 0);
      assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
    });
  }
});

test('忽略核对从正式快照显示最新观察，并将同一版本绑定到所选等待项命令', async () => {
  const original = waitingBossWorkspace();
  const latest = copy(original);
  latest.generation = 8;
  latest.data.sourceEvents[0].company = '合成最新公司';
  latest.data.sourceEvents[0].jobName = '合成最新岗位';
  const applicationId = latest.data.sourceApplications[0].id;
  const committed = copy(latest);
  committed.generation = 9;
  committed.data.sourceApplications[0].status = 'protected';
  committed.data.sourceApplications[0].reason = 'user_ignored_unresolved_observation';
  let refreshed = false;
  const f = fixture({
    initial: original,
    cached: original,
    custom: (call, { publish }) => {
      if (call.path === './__local/workspace' && refreshed)
        return response(publish({ workspace: latest, revision: 8 }));
      if (call.method === 'POST') return response(publish({ workspace: committed, revision: 9 }));
    },
  });
  assert.equal((await f.client.read()).data.sourceEvents[0].company, '合成旧公司');
  refreshed = true;
  let confirmation;
  const result = await bossClient.reviewAndIgnoreBossObservations({
    applicationIds: [applicationId],
    readWorkspaceForReview: f.client.readForReview,
    confirm: (reviewed) => {
      confirmation = reviewed;
      return true;
    },
    ignoreObservations: f.client.ignoreBossObservations,
  });
  assert.equal(confirmation.revision, 8);
  assert.equal(confirmation.state.generation, 8);
  assert.equal(confirmation.messageCount, 1);
  assert.deepEqual(confirmation.items, [
    {
      applicationId,
      reason: 'missing_job_details',
      candidate: '合成最新岗位',
      candidateCompany: '合成最新公司',
    },
  ]);
  const commands = f.calls.filter((call) => call.method === 'POST');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].parsed.type, 'ignore_boss_observations');
  assert.equal(commands[0].parsed.expectedRevision, 8);
  assert.deepEqual(commands[0].parsed.payload.applicationIds, [applicationId]);
  assert.deepEqual(result, { state: committed, ignored: 1, applicationIds: [applicationId] });
});

test('忽略核对取消后保留等待观察，不提交命令', async () => {
  const state = waitingBossWorkspace();
  const f = fixture({ initial: state, cached: state });
  let confirmed = 0;
  const result = await bossClient.reviewAndIgnoreBossObservations({
    applicationIds: [state.data.sourceApplications[0].id],
    readWorkspaceForReview: f.client.readForReview,
    confirm: () => {
      confirmed++;
      return false;
    },
    ignoreObservations: f.client.ignoreBossObservations,
  });
  assert.equal(result, null);
  assert.equal(confirmed, 1);
  assert.deepEqual(f.cache, state);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
});

test('忽略核对发现正式同步冲突时停止，不显示确认或提交命令', async () => {
  const original = waitingBossWorkspace();
  const latest = copy(original);
  latest.pending = {
    data: copy(latest.data),
    remote: copy(latest.data),
    conflicts: [],
    generation: latest.generation,
  };
  const f = fixture({
    initial: latest,
    cached: original,
    authorityValue: JSON.stringify({ workspaceId: '00000000-0000-4000-8000-000000000001' }),
  });
  await assert.rejects(
    bossClient.reviewAndIgnoreBossObservations({
      applicationIds: [original.data.sourceApplications[0].id],
      readWorkspaceForReview: f.client.readForReview,
      confirm: () => assert.fail('同步冲突时不能确认忽略'),
      ignoreObservations: f.client.ignoreBossObservations,
    }),
    { code: 'SYNC_CONFLICT' },
  );
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(f.cache.data.sourceApplications[0].status, 'waiting');
});

test('忽略核对中任一所选观察不再等待时整批停止，不缩小选择继续提交', async (t) => {
  for (const status of ['review', 'protected', 'no_effect', 'removed', 'deletedAt']) {
    await t.test(status, async () => {
      const original = waitingBossWorkspace();
      const changedId = addBossObservation(original, { messageId: 'synthetic-changed-message' });
      const latest = copy(original);
      if (status === 'removed') {
        latest.data.sourceEvents.pop();
        latest.data.sourceFacts.pop();
        latest.data.sourceApplications.pop();
      } else if (status === 'deletedAt') {
        latest.data.sourceApplications[1].deletedAt = '2026-10-21T08:00:00.000Z';
      } else {
        latest.data.sourceApplications[1].status = status;
        latest.data.sourceApplications[1].reason =
          status === 'protected'
            ? 'user_ignored_unresolved_observation'
            : status === 'review'
              ? 'attribution_message_multiple_jobs'
              : 'observation_only';
      }
      const f = fixture({
        initial: latest,
        cached: original,
        authorityValue: JSON.stringify({ workspaceId: '00000000-0000-4000-8000-000000000001' }),
      });
      await assert.rejects(
        bossClient.reviewAndIgnoreBossObservations({
          applicationIds: [original.data.sourceApplications[0].id, changedId],
          readWorkspaceForReview: f.client.readForReview,
          confirm: () => assert.fail('选择失效时不能确认部分忽略'),
          ignoreObservations: f.client.ignoreBossObservations,
        }),
        { code: 'BOSS_IGNORE_UNSAFE' },
      );
      assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
      assert.equal(f.cache.data.sourceApplications[0].status, 'waiting');
    });
  }
});

test('忽略失效选择整批停止后刷新选择，再次确认仅提交仍等待的观察', async () => {
  const original = waitingBossWorkspace();
  const invalidId = original.data.sourceApplications[0].id;
  const waitingId = addBossObservation(original, { messageId: 'synthetic-still-waiting' });
  const selected = new Set([invalidId, waitingId]);
  const latest = copy(original);
  latest.generation = 1;
  latest.data.sourceApplications[0].status = 'protected';
  latest.data.sourceApplications[0].reason = 'user_ignored_unresolved_observation';
  const committed = copy(latest);
  committed.generation = 2;
  committed.data.sourceApplications[1].status = 'protected';
  committed.data.sourceApplications[1].reason = 'user_ignored_unresolved_observation';
  let advanced = false;
  let confirmations = 0;
  const f = fixture({
    initial: original,
    cached: original,
    custom: (call, { publish }) => {
      if (call.path === './__local/workspace' && advanced)
        return response(publish({ workspace: latest, revision: 2 }));
      if (call.method === 'POST') return response(publish({ workspace: committed, revision: 3 }));
    },
  });
  await f.client.read();
  advanced = true;
  // The 15-second refresh may hide the resolved observation before the failed action.
  let state = await f.client.read();
  assert.deepEqual(
    bossWaitingItems(state.data).map((item) => item.applicationId),
    [waitingId],
  );
  const visibleChoices = [{ dataset: { bossIgnoreItem: waitingId } }];
  const button = { dataset: {} };
  syncBossIgnoreControls(
    {
      querySelector: () => button,
      querySelectorAll: (selector) => (selector.includes('strong') ? [{}, {}] : visibleChoices),
    },
    selected,
  );
  assert.deepEqual([...selected], [invalidId, waitingId]);
  const ignoreSelected = () =>
    bossClient.reviewAndIgnoreBossObservations({
      applicationIds: [...selected],
      readWorkspaceForReview: f.client.readForReview,
      confirm: () => {
        confirmations++;
        return true;
      },
      ignoreObservations: f.client.ignoreBossObservations,
    });
  await assert.rejects(ignoreSelected(), { code: 'BOSS_IGNORE_UNSAFE' });
  assert.equal(confirmations, 0);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
  assert.deepEqual([...selected], [invalidId, waitingId]);

  // After the rejected attempt, refresh and reconcile even if state already matches.
  state = await f.client.read();
  const retained = reconcileBossIgnoreSelection(selected, bossWaitingItems(state.data));
  selected.clear();
  for (const id of retained) selected.add(id);
  assert.deepEqual([...selected], [waitingId]);
  const result = await ignoreSelected();
  assert.equal(confirmations, 1);
  const commands = f.calls.filter((call) => call.method === 'POST');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].parsed.expectedRevision, 2);
  assert.deepEqual(commands[0].parsed.payload.applicationIds, [waitingId]);
  assert.equal(result.ignored, 1);
  assert.deepEqual(result.state, committed);
});

test('忽略核对拒绝缺失或无效正式版本，不把旧缓存作为写入依据', async (t) => {
  for (const revision of [undefined, 0, 1.5]) {
    await t.test(`revision=${revision}`, async () => {
      const state = waitingBossWorkspace();
      const f = fixture({
        initial: state,
        cached: state,
        custom: (call, { envelope }) =>
          call.path === './__local/workspace' ? response({ ...envelope(), revision }) : undefined,
      });
      await assert.rejects(
        bossClient.reviewAndIgnoreBossObservations({
          applicationIds: [state.data.sourceApplications[0].id],
          readWorkspaceForReview: f.client.readForReview,
          confirm: () => assert.fail('无正式版本时不能确认忽略'),
          ignoreObservations: f.client.ignoreBossObservations,
        }),
        { code: revision === 0 ? 'BOSS_IGNORE_UNSAFE' : 'LOCAL_WORKSPACE_PROTOCOL' },
      );
      assert.deepEqual(f.cache, state);
      assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
    });
  }
});

test('忽略核对确认后版本前进或服务拒绝冲突时，不换版本自动重放', async (t) => {
  for (const conflictAt of ['before-post', 'server']) {
    await t.test(conflictAt, async () => {
      const original = waitingBossWorkspace();
      const latest = copy(original);
      latest.generation = 2;
      latest.data.sourceEvents[0].company = '合成并发更新公司';
      let confirmed = 0;
      let rejected = false;
      const f = fixture({
        initial: original,
        cached: original,
        custom: (call, { publish }) => {
          if (
            call.path === './__local/workspace' &&
            ((confirmed && conflictAt === 'before-post') || rejected)
          )
            return response(publish({ workspace: latest, revision: 2 }));
          if (call.method === 'POST') {
            rejected = true;
            return response({ code: 'WORKSPACE_REVISION_CONFLICT', message: '合成版本冲突' }, 409);
          }
        },
      });
      await assert.rejects(
        bossClient.reviewAndIgnoreBossObservations({
          applicationIds: [original.data.sourceApplications[0].id],
          readWorkspaceForReview: f.client.readForReview,
          confirm: ({ state, revision }) => {
            assert.equal(revision, 1);
            assert.equal(state.data.sourceEvents[0].company, '合成旧公司');
            confirmed++;
            return true;
          },
          ignoreObservations: f.client.ignoreBossObservations,
        }),
        { code: 'WORKSPACE_REVISION_CONFLICT' },
      );
      assert.equal(confirmed, 1);
      const commands = f.calls.filter((call) => call.method === 'POST');
      assert.equal(commands.length, conflictAt === 'before-post' ? 0 : 1);
      if (commands.length) {
        assert.equal(commands[0].parsed.expectedRevision, 1);
        assert.deepEqual(commands[0].parsed.payload.applicationIds, [
          original.data.sourceApplications[0].id,
        ]);
      }
      assert.equal(f.cache.data.sourceApplications[0].status, 'waiting');
      assert.equal(f.cache.data.sourceEvents[0].company, '合成并发更新公司');
    });
  }
});

test('忽略核对合并同一消息的等待观察，只提交所选等待项并保留关联核对项', async () => {
  const state = waitingBossWorkspace();
  const firstId = state.data.sourceApplications[0].id;
  const deliveredId = addBossObservation(state, {
    messageId: 'synthetic-message',
    receiptStatus: 'delivered',
  });
  const reviewId = addBossObservation(state, {
    messageId: 'synthetic-message',
    receiptStatus: 'read',
    status: 'review',
  });
  const otherId = addBossObservation(state, { messageId: 'synthetic-other-message' });
  const committed = copy(state);
  committed.generation = 1;
  for (const application of committed.data.sourceApplications.slice(0, 2)) {
    application.status = 'protected';
    application.reason = 'user_ignored_unresolved_observation';
  }
  const f = fixture({
    initial: state,
    cached: state,
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  let confirmed = 0;
  const result = await bossClient.reviewAndIgnoreBossObservations({
    applicationIds: [firstId, deliveredId],
    readWorkspaceForReview: f.client.readForReview,
    confirm: ({ items, messageCount }) => {
      confirmed++;
      assert.equal(messageCount, 1);
      assert.equal(items.length, 2);
      assert.deepEqual(
        new Set(items.map((item) => item.applicationId)),
        new Set([firstId, deliveredId]),
      );
      return true;
    },
    ignoreObservations: f.client.ignoreBossObservations,
  });
  assert.equal(confirmed, 1);
  const commands = f.calls.filter((call) => call.method === 'POST');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].parsed.expectedRevision, 1);
  assert.deepEqual(
    new Set(commands[0].parsed.payload.applicationIds),
    new Set([firstId, deliveredId]),
  );
  assert.equal(result.ignored, 2);
  assert.deepEqual(new Set(result.applicationIds), new Set([firstId, deliveredId, reviewId]));
  assert.equal(
    result.state.data.sourceApplications.find((item) => item.id === reviewId).status,
    'review',
  );
  assert.equal(
    result.state.data.sourceApplications.find((item) => item.id === otherId).status,
    'waiting',
  );
  assert.deepEqual(result.state.data.sourceEvents, state.data.sourceEvents);
  assert.deepEqual(result.state.data.sourceFacts, state.data.sourceFacts);
});

test('资料确认命令使用已核对版本，丢失回复精确重试同一幂等请求', async () => {
  let posts = 0;
  const payload = {
    applicationIds: ['synthetic-ordinary-application'],
    opportunityId: 'synthetic-target',
    externalJobId: 'synthetic-job~',
    canonicalUrl: 'https://www.zhipin.com/job_detail/synthetic-job~.html',
  };
  const f = fixture({
    custom: (call, { envelope }) => {
      if (call.path !== './__local/workspace/commands') return;
      posts++;
      assert.equal(call.parsed.type, 'resolve_boss_job_details');
      assert.deepEqual(call.parsed.payload, payload);
      if (posts === 1) throw new Error('synthetic lost reply');
      return response({ ...envelope(), replayed: true });
    },
  });
  await f.client.read();
  await assert.rejects(f.client.resolveBossJobDetails(payload, 0), {
    code: 'WORKSPACE_REVISION_CONFLICT',
  });
  assert.equal(posts, 0);
  const saved = await f.client.resolveBossJobDetails(payload, 1);
  const commands = f.calls.filter((call) => call.path === './__local/workspace/commands');
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0].parsed, commands[1].parsed);
  assert.equal(f.calls.at(-1).path, './__local/workspace');
  assert.deepEqual(saved, f.cache);
});

test('资料确认版本冲突不自动换版本重放，保存失败不更改本机缓存', async () => {
  for (const [status, code] of [
    [409, 'WORKSPACE_REVISION_CONFLICT'],
    [500, 'SNAPSHOT_FAILED'],
  ]) {
    const f = fixture({
      custom: (call) =>
        call.path === './__local/workspace/commands'
          ? response({ message: 'synthetic save failed', code }, status)
          : undefined,
    });
    const original = structuredClone(f.cache);
    await assert.rejects(
      f.client.resolveBossJobDetails({ applicationIds: ['synthetic-application'] }, 1),
      { code },
    );
    assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
    assert.deepEqual(f.cache, original);
  }
});

test('核对快照只读取一次正式状态，资料与版本来自同一响应', async () => {
  let reads = 0;
  const f = fixture({
    authorityValue: JSON.stringify({ workspaceId: '00000000-0000-4000-8000-000000000001' }),
    custom: (call, { envelope }) => {
      if (call.path !== './__local/workspace') return;
      reads++;
      const current = envelope();
      current.revision = 7 + reads;
      current.workspace.generation = current.revision;
      return response(current);
    },
  });
  const reviewed = await f.client.readForReview();
  assert.equal(reads, 1);
  assert.equal(reviewed.revision, 8);
  assert.equal(reviewed.state.generation, 8);
  assert.equal(reviewed.workspaceId, '00000000-0000-4000-8000-000000000001');
  assert.deepEqual(reviewed.state, f.cache);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
});

test('核对快照串行等待已有修改完成，再返回最新正式版本', async () => {
  const committed = initialWorkspace();
  committed.generation = 1;
  committed.data.opportunities = [
    { id: 'before-review', company: '合成公司', role: '合成岗位', stage: '已触达' },
  ];
  const f = fixture({
    custom: (call, { publish }) =>
      call.method === 'POST' ? response(publish({ workspace: committed, revision: 2 })) : undefined,
  });
  const saving = f.client.editData((data) => {
    data.opportunities.push({
      id: 'before-review',
      company: '合成公司',
      role: '合成岗位',
      stage: '已触达',
    });
    return data;
  });
  const reviewing = f.client.readForReview();
  await saving;
  const reviewed = await reviewing;
  assert.equal(reviewed.revision, 2);
  assert.deepEqual(reviewed.state, committed);
  assert.deepEqual(f.cache, committed);
  const command = f.calls.find((call) => call.method === 'POST').parsed;
  assert.equal(command.expectedRevision, 1);
  assert.equal(command.type, 'edit_data');
  assert.deepEqual(command.payload.changes, [
    { group: 'opportunities', record: committed.data.opportunities[0] },
  ]);
});

test('核对快照拒绝离线缓存及静态模式，不把旧状态作为可提交依据', async () => {
  let offline = false;
  const f = fixture({
    custom: (call, { envelope }) => {
      if (offline) throw new TypeError('offline');
      if (call.path === './__local/workspace')
        return { ...response(envelope()), headers: new Headers({ ETag: '"online"' }) };
    },
  });
  await f.client.readForDisplay();
  const original = structuredClone(f.cache);
  offline = true;
  assert.deepEqual(await f.client.readForDisplay(), original);
  await assert.rejects(f.client.readForReview(), { code: 'LOCAL_WORKSPACE_UNAVAILABLE' });
  assert.equal(f.calls.at(-1).headers['If-None-Match'], '"online"');
  await assert.rejects(f.client.ignoreBossObservations(['synthetic-id'], 1), {
    code: 'LOCAL_WORKSPACE_UNAVAILABLE',
  });
  assert.deepEqual(f.cache, original);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
  const website = fixture({ hostname: 'example.com' });
  await assert.rejects(website.client.readForReview(), { code: 'LOCAL_WORKSPACE_REQUIRED' });
  assert.equal(website.calls.length, 0);
});

const commandEntrances = [
  {
    name: '普通编辑',
    run: (client, transformed = () => {}) =>
      client.editData((data) => {
        transformed();
        data.opportunities.push({
          id: 'delivery-job',
          company: '合成交付公司',
          role: '合成交付岗位',
          stage: '已触达',
        });
        return data;
      }),
  },
  {
    name: '固定命令',
    run: (client) => client.ignoreBossObservations(['synthetic-application'], 1),
  },
];

test('普通编辑无变化不生成命令，随后固定操作仍可正常保存', async () => {
  let ids = 0;
  const f = fixture({
    makeId: () => `synthetic-command-${++ids}`,
    custom: (call, { envelope }) => (call.method === 'POST' ? response(envelope()) : undefined),
  });
  assert.deepEqual(await f.client.editData((data) => data), initialWorkspace());
  assert.equal(ids, 0);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 0);
  await f.client.ignoreBossObservations(['synthetic-application'], 1);
  assert.equal(ids, 1);
  assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
});

test('固定操作和普通编辑共用串行顺序，编辑读取前一操作后的正式状态', async () => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const original = initialWorkspace();
  original.data.opportunities = [
    {
      id: 'existing-job',
      company: '合成公司',
      role: '已有岗位',
      stage: '已触达',
      notes: '操作前的正式内容',
    },
  ];
  const afterFixed = copy(original);
  afterFixed.generation = 1;
  afterFixed.data.opportunities[0].notes = '前一操作确认后的正式内容';
  const afterEdit = copy(afterFixed);
  afterEdit.generation = 2;
  afterEdit.data.opportunities.push({
    id: 'after-fixed-command',
    company: '合成串行公司',
    role: '合成串行岗位',
    stage: '已触达',
  });
  let transformations = 0;
  const f = fixture({
    initial: original,
    cached: original,
    custom: async (call, { publish }) => {
      if (call.method !== 'POST') return;
      if (call.parsed.type === 'ignore_boss_observations') {
        assert.equal(call.parsed.expectedRevision, 1);
        entered.resolve();
        await release.promise;
        return response(publish({ workspace: afterFixed, revision: 2 }));
      }
      assert.equal(call.parsed.type, 'edit_data');
      assert.equal(call.parsed.expectedRevision, 2);
      return response(publish({ workspace: afterEdit, revision: 3 }));
    },
  });
  await f.client.active();
  const fixed = f.client.ignoreBossObservations(['synthetic-application'], 1);
  const editing = f.client.editData((data) => {
    transformations++;
    assert.deepEqual(data.opportunities, afterFixed.data.opportunities);
    data.opportunities.push({
      id: 'after-fixed-command',
      company: '合成串行公司',
      role: '合成串行岗位',
      stage: '已触达',
    });
    return data;
  });
  try {
    await Promise.race([entered.promise, fixed]);
    assert.equal(transformations, 0);
    assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
  } finally {
    release.resolve();
    await Promise.allSettled([fixed, editing]);
  }
  assert.deepEqual(await fixed, afterFixed);
  assert.deepEqual(await editing, afterEdit);
  assert.deepEqual(f.cache, afterEdit);
  const command = f.calls.find((call) => call.parsed?.type === 'edit_data').parsed;
  assert.deepEqual(command.payload.changes, [
    { group: 'opportunities', record: afterEdit.data.opportunities[1] },
  ]);
  assert.deepEqual(
    f.calls.filter((call) => call.method === 'POST').map((call) => call.parsed.expectedRevision),
    [1, 2],
  );
});

test('两种命令入口的版本冲突只刷新，保存失败不留下候选修改', async (t) => {
  for (const entry of commandEntrances) {
    for (const [status, code] of [
      [409, 'WORKSPACE_REVISION_CONFLICT'],
      [500, 'SNAPSHOT_FAILED'],
    ]) {
      await t.test(`${entry.name} ${status}`, async () => {
        let attempted = false,
          transformed = 0;
        const f = fixture({
          custom: (call, { envelope }) => {
            if (call.method === 'POST') {
              attempted = true;
              return response({ code, message: 'synthetic rejected save' }, status);
            }
            if (call.path === './__local/workspace' && attempted) {
              const latest = envelope();
              latest.revision = 5;
              latest.workspace.generation = 5;
              return response(latest);
            }
          },
        });
        await assert.rejects(
          entry.run(f.client, () => transformed++),
          { code },
        );
        assert.equal(transformed, entry.name === '普通编辑' ? 1 : 0);
        assert.equal(f.calls.filter((call) => call.method === 'POST').length, 1);
        assert.equal(f.cache.generation, status === 409 ? 5 : 0);
        assert.equal(f.cache.data.opportunities.length, 0);
      });
    }
  }
});

test('两种入口丢失响应后重发原命令，旧回执不覆盖最新数据，缓存失败仍返回正式结果', async (t) => {
  for (const entry of commandEntrances) {
    for (const brokenCache of [false, true]) {
      await t.test(`${entry.name} cacheFailure=${brokenCache}`, async () => {
        let posts = 0,
          ids = 0;
        const f = fixture({
          brokenCache,
          makeId: () => `synthetic-command-${++ids}`,
          custom: (call, { envelope }) => {
            if (call.method === 'POST') {
              posts++;
              if (posts === 1) throw new TypeError('synthetic committed reply lost');
              const old = envelope();
              old.workspace.generation = 1;
              return response({ ...old, replayed: true });
            }
            if (call.path === './__local/workspace' && posts) {
              const latest = envelope();
              latest.revision = 7;
              latest.workspace.generation = 7;
              return response(latest);
            }
          },
        });
        const saved = await entry.run(f.client);
        const commands = f.calls.filter((call) => call.method === 'POST');
        assert.equal(commands.length, 2);
        assert.equal(ids, 1);
        assert.equal(commands[0].body, commands[1].body);
        assert.equal(saved.generation, 7);
        assert.equal(f.calls.at(-1).path, './__local/workspace');
        if (brokenCache) assert.ok(f.cacheFailures > 0);
        else assert.deepEqual(f.cache, saved);
      });
    }
  }
});
