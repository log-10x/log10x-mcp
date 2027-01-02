/**
 * Snapshot store tests. Covers put/get, TTL eviction, and id generation.
 */

import '../helpers/no-aws.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  newSnapshotId,
  putSnapshot,
  getSnapshot,
  getWizardSession,
  updateWizardSession,
  isMintedSnapshotId,
  _clearSnapshotStore,
} from '../../src/lib/discovery/snapshot-store.js';
import { SNAPSHOT_SCHEMA_VERSION, type DiscoverySnapshot } from '../../src/lib/discovery/types.js';

function fixture(id: string): DiscoverySnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: id,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    kubectl: {
      available: true,
      namespaces: [],
      probedNamespaces: [],
      forwarders: [],
      helmReleases: [],
      log10xApps: [],
      storageClasses: [],
      ingressClasses: [],
      backendAgents: [],
      serviceAccountIrsa: [],
    },
    aws: { available: false, s3Buckets: [], sqsQueues: [], cwLogGroups: [] },
    recommendations: { suggestedNamespace: 'logging', alreadyInstalled: {} },
    probeLog: [],
  };
}

test('newSnapshotId generates disc- prefixed UUIDs', () => {
  const a = newSnapshotId();
  const b = newSnapshotId();
  assert.notEqual(a, b);
  assert.match(a, /^disc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('put + get round-trip', () => {
  _clearSnapshotStore();
  const s = fixture('disc-test-1');
  putSnapshot(s);
  const got = getSnapshot('disc-test-1');
  assert.ok(got, 'should find the snapshot');
  assert.equal(got?.snapshotId, 'disc-test-1');
});

test('get returns undefined for unknown id', () => {
  _clearSnapshotStore();
  assert.equal(getSnapshot('disc-nope'), undefined);
});

test('only ids of the minted form name files on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-store-ids-'));
  process.env.LOG10X_ADVISOR_STATE_DIR = dir;
  try {
    const id = newSnapshotId();
    assert.ok(isMintedSnapshotId(id));
    assert.ok(isMintedSnapshotId(id.replace(/^disc-/, 'disc-uf-')));
    putSnapshot(fixture(id));
    updateWizardSession(id, { app: 'reporter' });
    _clearSnapshotStore();
    const bad = [`disc-uf-x/../${id}`, `../${dir.split('/').pop()}/${id}`, join(dir, id), `${id}/`, `disc-uf-${id}`];
    for (const b of bad) {
      assert.equal(isMintedSnapshotId(b), false, b);
      assert.equal(getSnapshot(b), undefined, b);
      updateWizardSession(b, { app: 'receiver' });
    }
    const { executeAdviseInstall } = await import('../../src/tools/advise-install.js');
    const out = await executeAdviseInstall({ snapshot_id: `disc-uf-x/../${id}` } as never, {} as never);
    assert.equal((out.data as { mode: string }).mode, 'missing_snapshot');
    assert.equal(JSON.parse(readFileSync(join(dir, `${id}.session.json`), 'utf8')).app, 'reporter');
    assert.equal(getWizardSession(id)?.app, 'reporter');
  } finally {
    delete process.env.LOG10X_ADVISOR_STATE_DIR;
  }
});
