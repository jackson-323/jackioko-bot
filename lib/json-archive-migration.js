'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { parser } = require('stream-json');
const { streamArray } = require('stream-json/streamers/StreamArray');
const { getClient, safeDatabaseError } = require('./turso');
const { getAccountId, ensureAccount } = require('./turso-repository');

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const ARCHIVE_SHARD = /^messages_[A-Za-z0-9_-]+\.json$/;
const CORE_FIELDS = new Set([
  'id', 'timestamp', 'sender', 'chat', 'messageType', 'type', 'text', 'fromMe'
]);
const DEFAULT_CHUNK_SIZE = 500;
const MAX_CHUNK_SIZE = 2000;

function safeIdentitySegment(value) {
  return typeof value === 'string' && SAFE_PATH_SEGMENT.test(value);
}

async function getDirectoryEntries(directory) {
  try {
    return (await fs.readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function isRegularFile(filePath) {
  try {
    const stats = await fs.lstat(filePath);
    return stats.isFile() && !stats.isSymbolicLink();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function findUserArchiveFiles(usersRoot, identity, databaseDir, sources) {
  const entries = await getDirectoryEntries(usersRoot);
  if (!entries.length) return;

  const rootMessageFile = path.join(usersRoot, 'messages.json');
  if (await isRegularFile(rootMessageFile)) {
    sources.push(makeSource(rootMessageFile, usersRoot, identity, databaseDir));
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const userDirectory = path.join(usersRoot, entry.name);
    const activeFile = path.join(userDirectory, 'messages.json');
    if (await isRegularFile(activeFile)) {
      sources.push(makeSource(activeFile, usersRoot, identity, databaseDir));
    }

    const archiveDirectory = path.join(userDirectory, 'archive');
    for (const archiveEntry of await getDirectoryEntries(archiveDirectory)) {
      if (!archiveEntry.isFile() || !ARCHIVE_SHARD.test(archiveEntry.name)) continue;
      const archiveFile = path.join(archiveDirectory, archiveEntry.name);
      if (await isRegularFile(archiveFile)) {
        sources.push(makeSource(archiveFile, usersRoot, identity, databaseDir));
      }
    }
  }
}

function makeSource(filePath, usersRoot, identity, databaseDir) {
  return {
    filePath,
    relativePath: path.relative(databaseDir, filePath).split(path.sep).join('/'),
    usersRoot,
    identity,
    mappingError: identity ? null : 'account_path_identity_invalid'
  };
}

async function scanBackupDirectory(backupRoot, result) {
  const rootEntries = await getDirectoryEntries(backupRoot);
  if (!rootEntries.length) return;
  result.backupRootsInspected += 1;

  const pending = rootEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(backupRoot, entry.name));

  while (pending.length) {
    const current = pending.pop();
    for (const entry of await getDirectoryEntries(current)) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'backups') pending.push(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name === 'messages.json' || ARCHIVE_SHARD.test(entry.name)) &&
        await isRegularFile(fullPath)
      ) {
        result.backupFilesExcluded += 1;
      }
    }
  }
}

async function discoverArchiveSources(databaseDir) {
  const resolvedDatabaseDir = path.resolve(databaseDir);
  const memoryRoot = path.join(resolvedDatabaseDir, 'memory');
  const sources = [];
  const mappings = new Map();
  const backupReport = { backupRootsInspected: 0, backupFilesExcluded: 0 };
  const mainIdentity = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const mainUsersRoot = path.join(memoryRoot, 'users');

  if (await getDirectoryEntries(mainUsersRoot).then((entries) => entries.length > 0)) {
    mappings.set(getAccountId(mainIdentity), mainIdentity);
    await findUserArchiveFiles(mainUsersRoot, mainIdentity, resolvedDatabaseDir, sources);
  }
  await scanBackupDirectory(path.join(memoryRoot, 'backups'), backupReport);

  const accountsRoot = path.join(memoryRoot, 'accounts');
  for (const ownerEntry of await getDirectoryEntries(accountsRoot)) {
    if (!ownerEntry.isDirectory()) continue;
    const ownerRoot = path.join(accountsRoot, ownerEntry.name);

    for (const numberEntry of await getDirectoryEntries(ownerRoot)) {
      if (!numberEntry.isDirectory()) continue;
      const numberRoot = path.join(ownerRoot, numberEntry.name);
      const accountMemoryRoot = path.join(numberRoot, 'memory');
      const usersRoot = path.join(accountMemoryRoot, 'users');
      const hasArchiveRoot = (await getDirectoryEntries(usersRoot)).length > 0;
      const identity = safeIdentitySegment(ownerEntry.name) &&
        safeIdentitySegment(numberEntry.name)
        ? { ownerId: ownerEntry.name, kind: 'website', numberId: numberEntry.name }
        : null;

      if (hasArchiveRoot) {
        if (identity) mappings.set(getAccountId(identity), identity);
        await findUserArchiveFiles(usersRoot, identity, resolvedDatabaseDir, sources);
      }
      await scanBackupDirectory(path.join(accountMemoryRoot, 'backups'), backupReport);
    }
  }

  sources.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    sources,
    mappings: [...mappings.values()].sort((left, right) => (
      `${left.kind}:${left.ownerId}:${left.numberId}`.localeCompare(
        `${right.kind}:${right.ownerId}:${right.numberId}`
      )
    )),
    archiveLocations: [
      'database/memory/users',
      'database/memory/accounts/{userId}/{numberId}/memory/users'
    ],
    backupReport
  };
}

async function fingerprintFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = createReadStream(filePath);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

function timestampToMilliseconds(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string') return null;

  const normalized = value.trim();
  if (/^\d+$/.test(normalized)) {
    const numeric = Number(normalized);
    return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(normalized)) return null;
  const parsed = Date.parse(normalized);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function classifyConversation(chat) {
  if (typeof chat !== 'string' || !chat.trim()) return null;
  if (chat.endsWith('@g.us')) return 'group';
  if (/@(?:s\.whatsapp\.net|lid)$/.test(chat)) return 'private';
  return null;
}

function normalizeMessage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'record_not_object' };
  }

  const chat = value.chat;
  if (typeof chat !== 'string' || !chat.trim()) {
    return { skipped: 'missing_conversation_jid' };
  }
  const conversationKind = classifyConversation(chat);
  if (!conversationKind) return { skipped: 'unsupported_conversation_jid' };

  const sentAtMs = timestampToMilliseconds(value.timestamp);
  const messageType = value.messageType || value.type;
  const errors = [];
  if (typeof value.id !== 'string' || !value.id.trim()) errors.push('missing_message_id');
  if (sentAtMs === null) errors.push('missing_or_invalid_timestamp');
  if (typeof value.sender !== 'string' || !value.sender.trim()) errors.push('missing_sender_jid');
  if (typeof messageType !== 'string' || !messageType.trim()) errors.push('missing_message_type');
  if (value.text !== undefined && value.text !== null && typeof value.text !== 'string') {
    errors.push('invalid_message_text');
  }
  if (![true, false, 0, 1].includes(value.fromMe)) {
    errors.push('missing_or_invalid_direction');
  }
  if (errors.length) return { errors };

  const metadata = {};
  for (const [key, metadataValue] of Object.entries(value)) {
    if (!CORE_FIELDS.has(key)) metadata[key] = metadataValue;
  }

  return {
    message: {
      conversationJid: chat,
      conversationKind,
      messageId: value.id,
      usesFallbackId: value.id === `MSG_${chat}_${value.sender}_${value.timestamp}`,
      sentAtMs,
      senderJid: value.sender,
      messageType,
      text: value.text ?? null,
      fromMe: value.fromMe === true || value.fromMe === 1,
      metadataJson: JSON.stringify(metadata)
    }
  };
}

async function readJsonArray(filePath, onRecord) {
  const output = streamArray();
  const pipelineDone = pipeline(createReadStream(filePath), parser(), output);
  const consume = async () => {
    let count = 0;
    for await (const item of output) {
      await onRecord(item.value, count);
      count += 1;
    }
    return count;
  };

  const [count] = await Promise.all([consume(), pipelineDone]);
  return count;
}

function newFileReport(source) {
  return {
    source: source.relativePath,
    identity: source.identity,
    recordsDiscovered: 0,
    estimatedImportUpperBound: 0,
    imported: 0,
    duplicate: 0,
    skipped: 0,
    failed: 0,
    fallbackMessageIds: 0,
    databaseWrites: 0,
    failureReasons: {},
    fileError: null
  };
}

function addCount(target, field, amount = 1) {
  target[field] += amount;
}

function recordReason(report, reason) {
  report.failureReasons[reason] = (report.failureReasons[reason] || 0) + 1;
}

function newSummary(mode, scan, chunkSize) {
  return {
    mode,
    databaseWrites: 0,
    filesDiscovered: scan.sources.length,
    recordsDiscovered: 0,
    estimatedImportUpperBound: 0,
    imported: 0,
    skipped: 0,
    duplicates: mode === 'dry-run' ? null : 0,
    failed: 0,
    fallbackMessageIds: 0,
    failedFiles: 0,
    unmappedFiles: 0,
    chunkSize,
    accountMappings: scan.mappings,
    archiveLocations: scan.archiveLocations,
    backupFilesExcluded: scan.backupReport.backupFilesExcluded,
    backupRootsInspected: scan.backupReport.backupRootsInspected,
    duplicateCheck: mode === 'dry-run'
      ? 'Existing database duplicates are not checked; no database reads or writes are performed.'
      : 'Database uniqueness is enforced by account, conversation JID, and message ID.',
    files: []
  };
}

function makeRunId(accountId, fingerprint) {
  return crypto.createHash('sha256')
    .update(`${accountId || 'unmapped'}\0${fingerprint}`)
    .digest('hex');
}

async function beginMigrationRun(client, source, accountId, fingerprint) {
  const runId = makeRunId(accountId, fingerprint);
  await client.execute({
    sql: `INSERT INTO migration_runs (
        run_id, account_id, source_path, source_fingerprint, status
      ) VALUES (?, ?, ?, ?, 'running')
      ON CONFLICT(run_id) DO UPDATE SET
        account_id = excluded.account_id,
        source_path = excluded.source_path,
        source_fingerprint = excluded.source_fingerprint,
        status = 'running',
        records_total = 0,
        records_succeeded = 0,
        records_failed = 0,
        error_summary = NULL,
        started_at = CURRENT_TIMESTAMP,
        completed_at = NULL`,
    args: [runId, accountId, source.relativePath, fingerprint]
  });
  return runId;
}

async function saveMigrationProgress(client, runId, report, status) {
  const summary = JSON.stringify({
    imported: report.imported,
    duplicate: report.duplicate,
    skipped: report.skipped,
    failed: report.failed,
    failureReasons: report.failureReasons,
    fileError: report.fileError
  });
  await client.execute({
    sql: `UPDATE migration_runs SET
        status = ?,
        records_total = ?,
        records_succeeded = ?,
        records_failed = ?,
        error_summary = ?,
        completed_at = CASE WHEN ? = 'running' THEN NULL ELSE CURRENT_TIMESTAMP END
      WHERE run_id = ?`,
    args: [
      status,
      report.recordsDiscovered,
      report.imported + report.duplicate,
      report.failed,
      summary,
      status,
      runId
    ]
  });
}

function conversationStatement(accountId, message) {
  return {
    sql: `INSERT INTO conversations (
        account_id, conversation_jid, kind, latest_message_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, conversation_jid) DO UPDATE SET
        latest_message_at = CASE
          WHEN conversations.latest_message_at IS NULL
            OR excluded.latest_message_at > conversations.latest_message_at
          THEN excluded.latest_message_at
          ELSE conversations.latest_message_at
        END,
        updated_at = CURRENT_TIMESTAMP`,
    args: [
      accountId,
      message.conversationJid,
      message.conversationKind,
      message.sentAtMs
    ]
  };
}

function messageStatement(accountId, message) {
  return {
    sql: `INSERT INTO messages (
        account_id, conversation_jid, message_id, sent_at_ms,
        sender_jid, message_type, text, from_me, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, conversation_jid, message_id) DO NOTHING`,
    args: [
      accountId,
      message.conversationJid,
      message.messageId,
      message.sentAtMs,
      message.senderJid,
      message.messageType,
      message.text,
      message.fromMe ? 1 : 0,
      message.metadataJson
    ]
  };
}

async function flushChunk({ chunk, source, report, mode, client, accountId, runId, onChunk }) {
  const valid = [];
  for (const entry of chunk) {
    if (entry.errors) {
      addCount(report, 'failed');
      for (const reason of entry.errors) recordReason(report, reason);
    } else if (entry.skipped) {
      addCount(report, 'skipped');
      recordReason(report, entry.skipped);
    } else if (!source.identity) {
      addCount(report, 'skipped');
      recordReason(report, source.mappingError || 'account_ownership_unresolved');
    } else {
      if (entry.message.usesFallbackId) addCount(report, 'fallbackMessageIds');
      valid.push(entry.message);
    }
  }

  if (mode === 'dry-run') {
    report.estimatedImportUpperBound += valid.length;
    if (onChunk) await onChunk({ records: chunk.length, valid: valid.length });
    return;
  }

  const statements = [];
  const conversations = new Set();
  for (const message of valid) {
    const conversationKey = message.conversationJid;
    if (!conversations.has(conversationKey)) {
      conversations.add(conversationKey);
      statements.push(conversationStatement(accountId, message));
    }
  }

  const messageResultIndices = [];
  for (const message of valid) {
    messageResultIndices.push(statements.length);
    statements.push(messageStatement(accountId, message));
  }

  if (statements.length) {
    let results;
    try {
      results = await client.batch(statements, 'write');
    } catch (error) {
      throw safeDatabaseError('Archive message chunk write failed', error);
    }
    for (const resultIndex of messageResultIndices) {
      if (Number(results[resultIndex].rowsAffected) === 1) {
        addCount(report, 'imported');
      } else {
        addCount(report, 'duplicate');
      }
    }
    report.databaseWrites += statements.length;
  }

  try {
    await saveMigrationProgress(client, runId, report, 'running');
  } catch (error) {
    throw safeDatabaseError('Archive migration progress update failed', error);
  }
  report.databaseWrites += 1;
  if (onChunk) await onChunk({ records: chunk.length, valid: valid.length });
}

async function runOneSource(source, { mode, client, chunkSize, onChunk }) {
  const report = newFileReport(source);
  let fingerprint;
  try {
    fingerprint = await fingerprintFile(source.filePath);
  } catch (error) {
    report.fileError = 'source_unreadable';
    report.failed += 1;
    return report;
  }

  let accountId = null;
  let runId = null;
  if (mode === 'apply') {
    try {
      if (source.identity) {
        const account = await ensureAccount(source.identity, client);
        accountId = account.account_id;
      }
      runId = await beginMigrationRun(client, source, accountId, fingerprint);
      report.databaseWrites += 1;
    } catch (error) {
      report.fileError = error.code || 'migration_run_initialization_failed';
      report.failed += 1;
      return report;
    }
  } else if (source.identity) {
    accountId = getAccountId(source.identity);
  }

  let chunk = [];
  let parseError = null;
  const flush = async () => {
    if (!chunk.length) return;
    const currentChunk = chunk;
    chunk = [];
    await flushChunk({
      chunk: currentChunk,
      source,
      report,
      mode,
      client,
      accountId,
      runId,
      onChunk
    });
  };

  try {
    await readJsonArray(source.filePath, async (value) => {
      addCount(report, 'recordsDiscovered');
      chunk.push(source.identity ? normalizeMessage(value) : { skipped: 'account_ownership_unresolved' });
      if (chunk.length >= chunkSize) await flush();
    });
    await flush();
  } catch (error) {
    parseError = error.code === 'TURSO_DATABASE_ERROR'
      ? 'database_chunk_write_failed'
      : 'malformed_or_unreadable_json_array';
    report.fileError = parseError;
    report.failed += 1;
    recordReason(report, parseError);
  }

  if (mode === 'apply' && runId) {
    try {
      const status = report.failed || !source.identity ? 'failed' : 'completed';
      await saveMigrationProgress(client, runId, report, status);
      report.databaseWrites += 1;
    } catch (error) {
      report.fileError = 'migration_progress_update_failed';
      report.failed += 1;
      recordReason(report, report.fileError);
    }
  }

  return report;
}

async function assertSchemaReady(client) {
  try {
    const result = await client.execute(
      'SELECT version FROM schema_migrations WHERE version = 1 LIMIT 1'
    );
    if (!result.rows.length) {
      const error = new Error('Turso schema migration version 1 is not applied.');
      error.code = 'TURSO_SCHEMA_NOT_READY';
      throw error;
    }
  } catch (error) {
    if (error.code === 'TURSO_SCHEMA_NOT_READY') throw error;
    throw safeDatabaseError('Unable to verify Turso migration schema', error);
  }
}

async function migrateJsonArchives({
  databaseDir = path.resolve(process.cwd(), 'database'),
  mode = 'dry-run',
  chunkSize = DEFAULT_CHUNK_SIZE,
  client: providedClient,
  onChunk
} = {}) {
  if (!['dry-run', 'apply'].includes(mode)) {
    throw new TypeError('mode must be "dry-run" or "apply".');
  }
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
    throw new RangeError(`chunkSize must be an integer from 1 to ${MAX_CHUNK_SIZE}.`);
  }

  const scan = await discoverArchiveSources(databaseDir);
  const summary = newSummary(mode, scan, chunkSize);
  let client = null;
  if (mode === 'apply') {
    client = providedClient || getClient();
    await assertSchemaReady(client);
  }

  for (const source of scan.sources) {
    const report = await runOneSource(source, { mode, client, chunkSize, onChunk });
    summary.files.push(report);
    summary.recordsDiscovered += report.recordsDiscovered;
    summary.imported += report.imported;
    summary.skipped += report.skipped;
    summary.failed += report.failed;
    summary.fallbackMessageIds += report.fallbackMessageIds;
    summary.failedFiles += report.fileError ? 1 : 0;
    if (!source.identity) summary.unmappedFiles += 1;
    if (mode === 'apply') summary.duplicates += report.duplicate;
    else summary.estimatedImportUpperBound += report.estimatedImportUpperBound;
    summary.databaseWrites += report.databaseWrites;
  }

  return summary;
}

module.exports = {
  discoverArchiveSources,
  migrateJsonArchives,
  normalizeMessage,
  timestampToMilliseconds,
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_SIZE
};
