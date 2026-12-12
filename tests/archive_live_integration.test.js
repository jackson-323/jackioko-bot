'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { after, before, test } = require('node:test');
const { createClient } = require('@libsql/client');
const { runMigrations } = require('../lib/turso-migrations');
const repository = require('../lib/turso-repository');
const { serializeArchiveRecord } = require('../modules/memory/archive-record');
const {
  TursoArchiveOutbox,
  createTursoArchiveOutbox,
  recoverPendingArchiveOutboxes
} = require('../modules/memory/turso-archive-outbox');
const MemorySystem = require('../modules/memory');

let client;
let temporaryRoot;
let archiveRoute;

const originalLoad = Module._load;
Module._load = function loadWithSessionManagerStub(request, parent, isMain) {
  if (
    request === '../whatsapp/session-manager' &&
    parent?.filename?.endsWith(path.join('web', 'routes', 'archive.js'))
  ) {
    return {
      getSession: () => null,
      getAllSessionStatuses: () => []
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
try {
  archiveRoute = require('../web/routes/archive');
} finally {
  Module._load = originalLoad;
}

before(async () => {
  client = createClient({ url: 'file::memory:' });
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'jackioko-live-archive-'));
  await runMigrations(client);
});

after(async () => {
  if (client) await client.close();
  if (temporaryRoot) await fs.rm(temporaryRoot, { recursive: true, force: true });
});

function message(overrides = {}) {
  return {
    id: 'stable-wa-message-id',
    chat: 'live-chat@s.whatsapp.net',
    sender: 'sender@s.whatsapp.net',
    type: 'conversation',
    text: 'live archive text',
    fromMe: false,
    isGroup: false,
    raw: { messageTimestamp: 1735689600 },
    ...overrides
  };
}

function createMemoryInstance(identity, directory, callOrder) {
  const memory = MemorySystem.createInstance({
    accountIdentity: identity,
    baseDir: directory,
    memoryRoot: path.join(directory, 'memory')
  });
  memory.config = {
    ...memory.config,
    storeOwnMessages: true,
    enableUserProfiles: false,
    enableGroupMemory: false,
    storeMedia: false
  };
  memory.extractor = {
    extract: async () => ({ text: 'live archive text', mediaInfo: null })
  };
  memory.storage = {
    storeMessage: async (incoming) => {
      callOrder.push('json');
      return {
        id: incoming.id,
        timestamp: 1735689600000,
        sender: incoming.sender,
        chat: incoming.chat,
        messageType: incoming.type,
        text: incoming.text,
        fromMe: incoming.fromMe
      };
    }
  };
  memory.indexer = { indexMessage: async () => {} };
  memory.memoryLogger = { log: () => {}, error: assert.fail };
  return memory;
}

async function createOutbox(identity, directory, options = {}) {
  const outbox = new TursoArchiveOutbox({
    directory,
    identity,
    writer: (accountIdentity, record) => repository.archiveMessage(
      accountIdentity,
      record,
      client
    ),
    autoStart: false,
    ...options
  });
  await outbox.init();
  return outbox;
}

test('message pipeline archives main account only after JSON persistence', async () => {
  const identity = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const directory = path.join(temporaryRoot, 'main');
  const callOrder = [];
  const memory = createMemoryInstance(identity, directory, callOrder);
  const outbox = await createOutbox(
    identity,
    path.join(directory, 'memory', 'turso-outbox')
  );
  memory.archiveOutbox = {
    enqueue: async (record) => {
      callOrder.push('outbox');
      return outbox.enqueue(record);
    }
  };

  await memory._processMessage(message());
  await outbox.flush();

  const rows = await repository.listMessages(
    identity,
    { conversationJid: 'live-chat@s.whatsapp.net' },
    client
  );
  assert.deepEqual(callOrder, ['json', 'outbox']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'live archive text');
  assert.equal(Number(rows[0].sent_at_ms), 1735689600000);
  await outbox.shutdown();
});

test('a persisted JSON message is enqueued even if later supplemental storage fails', async () => {
  const identity = { ownerId: 'live-user', kind: 'website', numberId: 'number-partial' };
  const directory = path.join(temporaryRoot, 'partial-storage');
  const callOrder = [];
  const memory = createMemoryInstance(identity, directory, callOrder);
  const persistedMessage = {
    id: 'stable-wa-message-id',
    timestamp: 1735689600000,
    sender: 'sender@s.whatsapp.net',
    chat: 'live-chat@s.whatsapp.net',
    messageType: 'conversation',
    text: 'live archive text',
    fromMe: false
  };
  memory.storage.storeMessage = async () => {
    callOrder.push('json');
    throw new Error('supplemental archive write failed');
  };
  memory.storage.getUserMessages = async () => {
    callOrder.push('json-read');
    return [persistedMessage];
  };
  const outbox = await createOutbox(
    identity,
    path.join(directory, 'memory', 'turso-outbox')
  );
  memory.archiveOutbox = {
    enqueue: async (record) => {
      callOrder.push('outbox');
      return outbox.enqueue(record);
    }
  };

  await memory._processMessage(message());
  await outbox.flush();
  const rows = await repository.listMessages(
    identity,
    { conversationJid: persistedMessage.chat },
    client
  );

  assert.deepEqual(callOrder, ['json', 'json-read', 'outbox']);
  assert.equal(rows.length, 1);
  await outbox.shutdown();
});

test('website numbers remain isolated and duplicate queued IDs are idempotent', async () => {
  const identityA = { ownerId: 'live-user', kind: 'website', numberId: 'number-a' };
  const identityB = { ownerId: 'live-user', kind: 'website', numberId: 'number-b' };
  const outboxA = await createOutbox(
    identityA,
    path.join(temporaryRoot, 'website-a', 'turso-outbox')
  );
  const outboxB = await createOutbox(
    identityB,
    path.join(temporaryRoot, 'website-b', 'turso-outbox')
  );
  const recordA = serializeArchiveRecord(identityA, message());
  const recordB = serializeArchiveRecord(identityB, message());

  assert.equal(await outboxA.enqueue(recordA), true);
  assert.equal(await outboxA.enqueue(recordA), false);
  assert.equal(await outboxB.enqueue(recordB), true);
  await outboxA.flush();
  await outboxB.flush();

  const rowsA = await repository.listMessages(
    identityA,
    { conversationJid: recordA.conversationJid },
    client
  );
  const rowsB = await repository.listMessages(
    identityB,
    { conversationJid: recordB.conversationJid },
    client
  );
  assert.equal(rowsA.length, 1);
  assert.equal(rowsB.length, 1);
  assert.notEqual(repository.getAccountId(identityA), repository.getAccountId(identityB));
  await outboxA.shutdown();
  await outboxB.shutdown();
});

test('missing WhatsApp timestamp is retained as null in Turso', async () => {
  const identity = { ownerId: 'live-user', kind: 'website', numberId: 'number-no-time' };
  const record = serializeArchiveRecord(identity, message({ raw: {} }));
  const outbox = await createOutbox(
    identity,
    path.join(temporaryRoot, 'missing-time', 'turso-outbox')
  );

  assert.equal(record.sentAtMs, null);
  await outbox.enqueue(record);
  await outbox.flush();
  const rows = await repository.listMessages(
    identity,
    { conversationJid: record.conversationJid },
    client
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sent_at_ms, null);
  await outbox.shutdown();
});

test('temporary Turso outage persists a retry for recovery after restart', async () => {
  const identity = { ownerId: 'live-user', kind: 'website', numberId: 'number-retry' };
  const memoryRoot = path.join(temporaryRoot, 'restart', 'memory');
  const directory = path.join(
    memoryRoot,
    'accounts',
    identity.ownerId,
    identity.numberId,
    'memory',
    'turso-outbox'
  );
  const record = serializeArchiveRecord(identity, message({
    id: 'restart-message-id',
    chat: 'restart-chat@s.whatsapp.net'
  }));
  let writeCalls = 0;
  const failingWriter = async () => {
    writeCalls += 1;
    const error = new Error('simulated outage');
    error.code = 'ETIMEDOUT';
    error.retryable = true;
    throw error;
  };
  const firstProcess = await createOutbox(identity, directory, {
    writer: failingWriter,
    retryBaseMs: 0
  });

  await firstProcess.enqueue(record);
  await firstProcess.flush();
  assert.equal(firstProcess.pending.size, 1);
  assert.equal(writeCalls, 1);
  await firstProcess.shutdown();

  const recoveredWrites = [];
  const recoveryOptions = {
    autoStart: false,
    writer: async (accountIdentity, pendingRecord) => {
      recoveredWrites.push({ accountIdentity, pendingRecord });
    }
  };
  await recoverPendingArchiveOutboxes(memoryRoot, recoveryOptions);
  const restartedProcess = createTursoArchiveOutbox({
    ...recoveryOptions,
    directory,
    identity
  });
  assert.equal(restartedProcess.pending.size, 1);
  await restartedProcess.flush();
  assert.equal(restartedProcess.pending.size, 0);
  assert.equal(recoveredWrites.length, 1);
  assert.equal(recoveredWrites[0].pendingRecord.messageId, 'restart-message-id');
  await restartedProcess.shutdown();
});

test('a timed-out write releases the worker while retaining a retryable record', async () => {
  const identity = { ownerId: 'live-user', kind: 'website', numberId: 'number-timeout' };
  const directory = path.join(temporaryRoot, 'timeout', 'turso-outbox');
  const record = serializeArchiveRecord(identity, message({
    id: 'timeout-message-id',
    chat: 'timeout-chat@s.whatsapp.net'
  }));
  let releaseFirstWrite;
  let writeCalls = 0;
  const outbox = await createOutbox(identity, directory, {
    writeTimeoutMs: 5,
    retryBaseMs: 0,
    writer: () => {
      writeCalls += 1;
      if (writeCalls === 1) {
        return new Promise((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      return Promise.resolve({ inserted: true });
    }
  });

  await outbox.enqueue(record);
  await outbox.flush();
  assert.equal(outbox.pending.size, 1);
  assert.equal(outbox.activeWrite, null);
  await outbox.flush();
  assert.equal(outbox.pending.size, 0);
  assert.equal(writeCalls, 2);

  releaseFirstWrite({ inserted: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outbox.pending.size, 0);
  await outbox.shutdown();
});

test('archive pages are scoped, ordered, filtered and compatible with portal response shape', async () => {
  const identity = { ownerId: 'live-user', kind: 'website', numberId: 'number-pages' };
  const chat = 'pages-chat@s.whatsapp.net';
  const payloads = [
    { messageId: 'page-a', sentAtMs: 1000, text: 'find this' },
    { messageId: 'page-b', sentAtMs: 2000, text: 'find this' },
    { messageId: 'page-c', sentAtMs: 3000, text: 'not this' }
  ];
  for (const payload of payloads) {
    await repository.archiveMessage(identity, {
      conversationJid: chat,
      conversationKind: 'private',
      senderJid: 'page-sender@s.whatsapp.net',
      messageType: 'conversation',
      fromMe: false,
      metadata: {},
      ...payload
    }, client);
  }

  const pageOne = await repository.listArchiveMessages(identity, {
    page: 1,
    limit: 1,
    search: 'find',
    sender: 'page-sender@s.whatsapp.net',
    chat,
    fromMs: 1000,
    toMs: 3000
  }, client);
  const pageTwo = await repository.listArchiveMessages(identity, {
    page: 2,
    limit: 1,
    search: 'find',
    sender: 'page-sender@s.whatsapp.net',
    chat,
    fromMs: 1000,
    toMs: 3000
  }, client);
  const mapped = archiveRoute.mapDatabaseMessage(pageOne.rows[0]);
  const response = archiveRoute.createArchivePageResponse(
    identity.numberId,
    [mapped],
    1,
    1,
    pageOne.hasMore
  );

  assert.equal(pageOne.rows[0].message_id, 'page-b');
  assert.equal(pageOne.hasMore, true);
  assert.equal(pageTwo.rows[0].message_id, 'page-a');
  assert.equal(pageTwo.hasMore, false);
  assert.deepEqual(Object.keys(response), ['success', 'data']);
  assert.deepEqual(Object.keys(response.data), [
    'numberId',
    'messages',
    'page',
    'limit',
    'hasMore'
  ]);
  assert.equal(response.data.messages[0].id, 'page-b');
  assert.equal(response.data.messages[0].timestamp, 2000);
});

test('JSON historical archives remain readable and missing timestamps sort last', async () => {
  const memoryRoot = path.join(temporaryRoot, 'historical', 'memory');
  const messagesPath = path.join(memoryRoot, 'users', '15550001', 'messages.json');
  await fs.mkdir(path.dirname(messagesPath), { recursive: true });
  await fs.writeFile(messagesPath, JSON.stringify([
    { id: 'historical-no-time', timestamp: null, sender: 'sender', chat: 'chat', text: 'old' },
    { id: 'historical-new', timestamp: 2000, sender: 'sender', chat: 'chat', text: 'new' },
    { id: 'historical-old', timestamp: 1000, sender: 'sender', chat: 'chat', text: 'old' }
  ]));

  const messages = await archiveRoute.collectMessages(memoryRoot, {
    search: '',
    sender: null,
    chat: null,
    from: null,
    to: null
  });
  const datedOnly = await archiveRoute.collectMessages(memoryRoot, {
    search: '',
    sender: null,
    chat: null,
    from: 0,
    to: 3000
  });

  assert.deepEqual(messages.map((item) => item.id), [
    'historical-new',
    'historical-old',
    'historical-no-time'
  ]);
  assert.deepEqual(datedOnly.map((item) => item.id), [
    'historical-new',
    'historical-old'
  ]);
});
