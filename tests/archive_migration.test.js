'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createClient } = require('@libsql/client');
const { runMigrations } = require('../lib/turso-migrations');
const { listMessages } = require('../lib/turso-repository');
const { migrateJsonArchives } = require('../lib/json-archive-migration');

let tempRoot;
let databaseDir;
let client;

function makeMessage(id, overrides = {}) {
  return {
    id,
    timestamp: 1735689600000,
    sender: 'sender@s.whatsapp.net',
    chat: 'chat@s.whatsapp.net',
    messageType: 'conversation',
    text: `message ${id}`,
    fromMe: false,
    mediaInfo: { type: 'image', mimetype: 'image/png' },
    ...overrides
  };
}

async function writeArchive(relativePath, recordsOrRaw) {
  const filePath = path.join(databaseDir, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const contents = typeof recordsOrRaw === 'string'
    ? recordsOrRaw
    : JSON.stringify(recordsOrRaw);
  await fs.writeFile(filePath, contents, 'utf8');
  return filePath;
}

async function useArchiveDirectory(name) {
  databaseDir = path.join(tempRoot, name);
  await fs.mkdir(databaseDir, { recursive: true });
}

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'jackioko-archive-migration-'));
  client = createClient({ url: 'file::memory:' });
  await runMigrations(client);
});

after(async () => {
  if (client) await client.close();
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
});

test('dry-run reports candidates and makes no database calls', async () => {
  await useArchiveDirectory('dry-run');
  await writeArchive('memory/users/main-sender/messages.json', [makeMessage('dry-1')]);
  const forbiddenClient = {
    execute: async () => assert.fail('dry-run must not read or write Turso'),
    batch: async () => assert.fail('dry-run must not batch Turso writes')
  };

  const report = await migrateJsonArchives({
    databaseDir,
    mode: 'dry-run',
    client: forbiddenClient,
    chunkSize: 1
  });

  assert.equal(report.databaseWrites, 0);
  assert.equal(report.recordsDiscovered, 1);
  assert.equal(report.estimatedImportUpperBound, 1);
  assert.equal(report.files[0].identity.kind, 'main');
  assert.equal(report.imported, 0);
  assert.equal(report.duplicates, null);
});

test('does not infer ownership for archive paths with invalid account identifiers', async () => {
  await useArchiveDirectory('unmapped');
  await writeArchive(
    'memory/accounts/user!invalid/wa-invalid/memory/users/contact/messages.json',
    [makeMessage('unmapped-1')]
  );
  const report = await migrateJsonArchives({ databaseDir, mode: 'dry-run' });

  assert.equal(report.unmappedFiles, 1);
  assert.equal(report.files[0].identity, null);
  assert.equal(report.files[0].skipped, 1);
  assert.equal(report.files[0].failureReasons.account_ownership_unresolved, 1);
  assert.equal(report.databaseWrites, 0);
});

test('deduplicates stable IDs within an account while keeping other account data separate', async () => {
  await useArchiveDirectory('deduplication');
  const sharedId = 'stable-wa-id';
  const mainPath = 'memory/users/main-sender/messages.json';
  const websitePath = 'memory/accounts/user-10/wa-20/memory/users/contact/messages.json';
  await writeArchive(mainPath, [
    makeMessage(sharedId),
    makeMessage(sharedId, { text: 'duplicate record' })
  ]);
  await writeArchive(websitePath, [makeMessage(sharedId)]);

  const report = await migrateJsonArchives({ databaseDir, mode: 'apply', client, chunkSize: 1 });
  const mainMessages = await listMessages(
    { ownerId: 'main', kind: 'main', numberId: 'main' },
    { conversationJid: 'chat@s.whatsapp.net' },
    client
  );
  const websiteMessages = await listMessages(
    { ownerId: 'user-10', kind: 'website', numberId: 'wa-20' },
    { conversationJid: 'chat@s.whatsapp.net' },
    client
  );

  assert.equal(report.imported, 2);
  assert.equal(report.duplicates, 1);
  assert.equal(mainMessages.length, 1);
  assert.equal(websiteMessages.length, 1);
  assert.deepEqual(report.accountMappings.map((item) => item.kind), ['main', 'website']);
});

test('resumes an interrupted chunked migration without inserting duplicate messages', async () => {
  await useArchiveDirectory('resume');
  const archivePath = 'memory/accounts/user-resume/wa-resume/memory/users/c/messages.json';
  await writeArchive(archivePath, [
    makeMessage('resume-1'),
    makeMessage('resume-2'),
    makeMessage('resume-3'),
    makeMessage('resume-4')
  ]);
  let batchCalls = 0;
  const interruptedClient = {
    execute: (...args) => client.execute(...args),
    batch: (...args) => {
      batchCalls += 1;
      if (batchCalls === 2) {
        const error = new Error('simulated interruption');
        error.code = 'SIMULATED_INTERRUPT';
        return Promise.reject(error);
      }
      return client.batch(...args);
    }
  };

  const firstAttempt = await migrateJsonArchives({
    databaseDir,
    mode: 'apply',
    client: interruptedClient,
    chunkSize: 2
  });
  assert.equal(firstAttempt.imported, 2);
  assert.equal(firstAttempt.failedFiles, 1);

  const resumed = await migrateJsonArchives({
    databaseDir,
    mode: 'apply',
    client,
    chunkSize: 2
  });
  const messages = await listMessages(
    { ownerId: 'user-resume', kind: 'website', numberId: 'wa-resume' },
    { conversationJid: 'chat@s.whatsapp.net', limit: 10 },
    client
  );
  const runs = await client.execute({
    sql: 'SELECT status, records_total, records_succeeded FROM migration_runs WHERE source_path = ?',
    args: [archivePath]
  });

  assert.equal(resumed.imported, 2);
  assert.equal(resumed.duplicates, 2);
  assert.equal(messages.length, 4);
  assert.equal(runs.rows.length, 1);
  assert.equal(runs.rows[0].status, 'completed');
  assert.equal(Number(runs.rows[0].records_total), 4);
  assert.equal(Number(runs.rows[0].records_succeeded), 4);
});

test('reports malformed JSON and missing timestamps instead of discarding them', async () => {
  await useArchiveDirectory('malformed');
  await writeArchive(
    'memory/accounts/user-bad/wa-bad/memory/users/a/messages.json',
    '[{"id":"bad-json-1","timestamp":1735689600000,"sender":"x@s.whatsapp.net","chat":"y@s.whatsapp.net","messageType":"conversation","fromMe":false},'
  );
  await writeArchive(
    'memory/accounts/user-time/wa-time/memory/users/a/messages.json',
    [makeMessage('no-time', { timestamp: undefined })]
  );

  const report = await migrateJsonArchives({ databaseDir, mode: 'dry-run' });
  const malformed = report.files.find((file) => file.source.includes('user-bad'));
  const missingTime = report.files.find((file) => file.source.includes('user-time'));

  assert.equal(malformed.fileError, 'malformed_or_unreadable_json_array');
  assert.equal(malformed.failed, 1);
  assert.equal(missingTime.failed, 1);
  assert.equal(missingTime.failureReasons.missing_or_invalid_timestamp, 1);
});

test('streams large arrays in bounded chunks', async () => {
  await useArchiveDirectory('large');
  const count = 1105;
  const records = Array.from({ length: count }, (_, index) => makeMessage(`large-${index}`));
  await writeArchive(
    'memory/accounts/user-large/wa-large/memory/users/c/messages.json',
    records
  );
  const observedChunks = [];

  const report = await migrateJsonArchives({
    databaseDir,
    mode: 'dry-run',
    chunkSize: 125,
    onChunk: (chunk) => observedChunks.push(chunk.records)
  });

  assert.equal(report.recordsDiscovered, count);
  assert.ok(observedChunks.length >= Math.ceil(count / 125));
  assert.ok(observedChunks.every((size) => size <= 125));
  assert.equal(report.databaseWrites, 0);
});

test('preserves timestamp, message type, text, IDs, and non-core metadata', async () => {
  await useArchiveDirectory('metadata');
  const archivePath = 'memory/accounts/user-meta/wa-meta/memory/users/c/messages.json';
  const original = makeMessage('meta-id', {
    timestamp: '2025-01-02T03:04:05.000Z',
    messageType: 'imageMessage',
    customField: { source: 'archive' }
  });
  await writeArchive(archivePath, [original]);

  await migrateJsonArchives({ databaseDir, mode: 'apply', client });
  const result = await client.execute({
    sql: `SELECT message_id, sent_at_ms, sender_jid, message_type, text, metadata_json
      FROM messages WHERE message_id = ?`,
    args: ['meta-id']
  });

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].sent_at_ms, Date.parse(original.timestamp));
  assert.equal(result.rows[0].message_type, 'imageMessage');
  assert.equal(result.rows[0].text, original.text);
  assert.deepEqual(JSON.parse(result.rows[0].metadata_json).customField, original.customField);
});
