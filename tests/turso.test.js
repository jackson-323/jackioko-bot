'use strict';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createClient } = require('@libsql/client');
const { createTursoDatabase } = require('../lib/turso');
const { runMigrations } = require('../lib/turso-migrations');
const repository = require('../lib/turso-repository');
const initialSchema = require('../database/migrations/001_initial_schema');

let client;

before(async () => {
  client = createClient({ url: 'file::memory:' });
});

after(async () => {
  if (client) await client.close();
});

function archivePayload(overrides = {}) {
  return {
    conversationJid: 'archive-chat@s.whatsapp.net',
    conversationKind: 'private',
    messageId: 'archive-message-1',
    sentAtMs: 1735689600000,
    senderJid: 'sender@s.whatsapp.net',
    messageType: 'conversation',
    text: 'archived text',
    fromMe: false,
    metadata: { source: 'test' },
    ...overrides
  };
}

test('requires a database URL and remote auth token without exposing credentials', async () => {
  const missingUrl = createTursoDatabase({ env: {}, clientFactory: () => assert.fail() });
  assert.throws(() => missingUrl.getClient(), {
    code: 'TURSO_CONFIGURATION_ERROR',
    message: /TURSO_DATABASE_URL/
  });

  const insecureUrl = createTursoDatabase({
    env: { TURSO_DATABASE_URL: 'http://example.turso.io', TURSO_AUTH_TOKEN: 'private' },
    clientFactory: () => assert.fail()
  });
  assert.throws(() => insecureUrl.getClient(), { code: 'TURSO_CONFIGURATION_ERROR' });

  const missingToken = createTursoDatabase({
    env: { TURSO_DATABASE_URL: 'libsql://example.turso.io' },
    clientFactory: () => assert.fail()
  });
  assert.throws(() => missingToken.getClient(), {
    code: 'TURSO_CONFIGURATION_ERROR',
    message: /TURSO_AUTH_TOKEN/
  });
});

test('uses one client and returns safe health-check failures', async () => {
  let creates = 0;
  const fakeClient = {
    execute: async () => {
      throw new Error('request failed for https://example?token=private');
    },
    close: async () => {}
  };
  const database = createTursoDatabase({
    env: {
      TURSO_DATABASE_URL: 'libsql://example.turso.io',
      TURSO_AUTH_TOKEN: 'private'
    },
    clientFactory: () => {
      creates += 1;
      return fakeClient;
    }
  });

  assert.equal(database.getClient(), fakeClient);
  assert.equal(database.getClient(), fakeClient);
  assert.equal(creates, 1);
  await assert.rejects(database.checkHealth(), (error) => {
    assert.equal(error.code, 'TURSO_DATABASE_ERROR');
    assert.doesNotMatch(error.message, /private|example\.turso\.io/);
    return true;
  });
});

test('creates the schema once and records a versioned migration', async () => {
  const firstRun = await runMigrations(client);
  const secondRun = await runMigrations(client);
  const ledger = await client.execute(
    'SELECT version, name FROM schema_migrations ORDER BY version'
  );
  const messagesColumns = await client.execute('PRAGMA table_info(messages)');
  const database = createTursoDatabase({
    env: { TURSO_DATABASE_URL: 'file::memory:' },
    clientFactory: () => client
  });
  const health = await database.checkHealth();

  assert.deepEqual(firstRun, { applied: [1, 2], currentVersion: 2 });
  assert.deepEqual(secondRun, { applied: [], currentVersion: 2 });
  assert.equal(ledger.rows.length, 2);
  assert.equal(ledger.rows[0].name, 'initial_account_scoped_schema');
  assert.equal(ledger.rows[1].name, 'allow_missing_message_timestamps');
  assert.equal(Number(messagesColumns.rows.find((row) => row.name === 'sent_at_ms').notnull), 0);
  assert.equal(health.ok, true);
});

test('upgrading version 1 preserves existing messages and media', async () => {
  const legacyClient = createClient({ url: 'file::memory:' });
  try {
    await legacyClient.execute('PRAGMA foreign_keys = ON');
    await legacyClient.execute(`CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    for (const statement of initialSchema.statements) {
      await legacyClient.execute(statement);
    }
    await legacyClient.execute({
      sql: 'INSERT INTO schema_migrations (version, name) VALUES (1, ?)',
      args: [initialSchema.name]
    });
    await legacyClient.execute({
      sql: `INSERT INTO accounts (account_id, owner_id, kind, number_id)
        VALUES ('main', 'main', 'main', 'main')`
    });
    await legacyClient.execute({
      sql: `INSERT INTO conversations (account_id, conversation_jid, kind, latest_message_at)
        VALUES ('main', 'upgrade-chat@g.us', 'group', 1735689600000)`
    });
    await legacyClient.execute({
      sql: `INSERT INTO messages (
          account_id, conversation_jid, message_id, sent_at_ms, sender_jid,
          message_type, text, from_me, metadata_json, created_at
        ) VALUES (
          'main', 'upgrade-chat@g.us', 'upgrade-message', 1735689600000,
          'sender@s.whatsapp.net', 'imageMessage', 'legacy text', 0,
          '{"legacy":true}', '2025-01-01 00:00:00'
        )`
    });
    await legacyClient.execute({
      sql: `INSERT INTO media (
          account_id, media_id, conversation_jid, message_id,
          media_type, mime_type, filename, availability
        ) VALUES (
          'main', 'upgrade-media', 'upgrade-chat@g.us', 'upgrade-message',
          'image', 'image/jpeg', 'photo.jpg', 'available'
        )`
    });

    const result = await runMigrations(legacyClient);
    const message = await legacyClient.execute({
      sql: 'SELECT sent_at_ms, text, metadata_json, created_at FROM messages WHERE message_id = ?',
      args: ['upgrade-message']
    });
    const media = await legacyClient.execute({
      sql: 'SELECT media_id, filename, availability FROM media WHERE media_id = ?',
      args: ['upgrade-media']
    });
    const foreignKeyViolations = await legacyClient.execute('PRAGMA foreign_key_check');

    assert.deepEqual(result, { applied: [2], currentVersion: 2 });
    assert.equal(message.rows.length, 1);
    assert.equal(Number(message.rows[0].sent_at_ms), 1735689600000);
    assert.equal(message.rows[0].text, 'legacy text');
    assert.equal(message.rows[0].metadata_json, '{"legacy":true}');
    assert.equal(message.rows[0].created_at, '2025-01-01 00:00:00');
    assert.equal(media.rows.length, 1);
    assert.equal(media.rows[0].filename, 'photo.jpg');
    assert.equal(media.rows[0].availability, 'available');
    assert.equal(foreignKeyViolations.rows.length, 0);
  } finally {
    await legacyClient.close();
  }
});

test('atomic archive operation writes for the main account and advances conversation time', async () => {
  await runMigrations(client);
  const main = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const conversationJid = 'archive-main@g.us';

  const first = await repository.archiveMessage(main, archivePayload({
    conversationJid,
    conversationKind: 'group',
    messageId: 'main-latest',
    sentAtMs: 3000
  }), client);
  const older = await repository.archiveMessage(main, archivePayload({
    conversationJid,
    conversationKind: 'group',
    messageId: 'main-older',
    sentAtMs: 2000
  }), client);
  const duplicate = await repository.archiveMessage(main, archivePayload({
    conversationJid,
    conversationKind: 'group',
    messageId: 'main-latest',
    sentAtMs: 9000
  }), client);
  const latest = await client.execute({
    sql: 'SELECT latest_message_at FROM conversations WHERE account_id = ? AND conversation_jid = ?',
    args: [repository.getAccountId(main), conversationJid]
  });
  const messages = await repository.listMessages(main, { conversationJid, limit: 10 }, client);

  assert.equal(first.inserted, true);
  assert.equal(first.duplicate, false);
  assert.equal(older.inserted, true);
  assert.equal(duplicate.inserted, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(Number(latest.rows[0].latest_message_at), 3000);
  assert.equal(messages.length, 2);
});

test('atomic archive operation isolates website owners and connected numbers', async () => {
  await runMigrations(client);
  const numberA = { ownerId: 'web-owner', kind: 'website', numberId: 'wa-a' };
  const numberB = { ownerId: 'web-owner', kind: 'website', numberId: 'wa-b' };
  const otherOwner = { ownerId: 'other-owner', kind: 'website', numberId: 'wa-a' };
  const payload = archivePayload({
    conversationJid: 'shared-jid@s.whatsapp.net',
    messageId: 'same-whatsapp-id'
  });

  await repository.archiveMessage(numberA, payload, client);
  await repository.archiveMessage(numberB, {
    ...payload,
    accountId: repository.getAccountId(numberA)
  }, client);
  await repository.archiveMessage(otherOwner, payload, client);

  const numberAMessages = await repository.listMessages(
    numberA,
    { conversationJid: payload.conversationJid },
    client
  );
  const numberBMessages = await repository.listMessages(
    numberB,
    { conversationJid: payload.conversationJid },
    client
  );
  const ownerMessages = await repository.listMessages(
    otherOwner,
    { conversationJid: payload.conversationJid },
    client
  );

  assert.equal(numberAMessages.length, 1);
  assert.equal(numberBMessages.length, 1);
  assert.equal(ownerMessages.length, 1);
  assert.notEqual(repository.getAccountId(numberA), repository.getAccountId(numberB));
  assert.notEqual(repository.getAccountId(numberA), repository.getAccountId(otherOwner));
});

test('atomic archive operation preserves missing timestamps as null', async () => {
  await runMigrations(client);
  const main = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const result = await repository.archiveMessage(main, archivePayload({
    messageId: 'no-timestamp',
    sentAtMs: null
  }), client);
  const row = await client.execute({
    sql: `SELECT sent_at_ms FROM messages
      WHERE account_id = ? AND conversation_jid = ? AND message_id = ?`,
    args: [repository.getAccountId(main), 'archive-chat@s.whatsapp.net', 'no-timestamp']
  });

  assert.equal(result.inserted, true);
  assert.equal(row.rows.length, 1);
  assert.equal(row.rows[0].sent_at_ms, null);
});

test('atomic archive operation reports temporary failures without retrying', async () => {
  const main = { ownerId: 'main', kind: 'main', numberId: 'main' };
  let transactionCount = 0;
  let executeCount = 0;
  let rollbackCount = 0;
  const temporaryError = Object.assign(new Error('temporary timeout'), { code: 'ETIMEDOUT' });
  const failingClient = {
    transaction: async () => {
      transactionCount += 1;
      return {
        execute: async () => {
          executeCount += 1;
          throw temporaryError;
        },
        rollback: async () => {
          rollbackCount += 1;
        },
        commit: async () => assert.fail('failed writes must not commit')
      };
    }
  };

  await assert.rejects(
    repository.archiveMessage(main, archivePayload(), failingClient),
    (error) => {
      assert.equal(error.code, 'TURSO_DATABASE_ERROR');
      assert.equal(error.retryable, true);
      return true;
    }
  );
  assert.equal(transactionCount, 1);
  assert.equal(executeCount, 1);
  assert.equal(rollbackCount, 1);
});

test('isolates main and website accounts, including numbers owned by the same user', async () => {
  await runMigrations(client);
  const websiteOne = { ownerId: 'user-1', kind: 'website', numberId: 'number-a' };
  const websiteTwo = { ownerId: 'user-1', kind: 'website', numberId: 'number-b' };
  const anotherOwner = { ownerId: 'user-2', kind: 'website', numberId: 'number-a' };
  const main = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const jid = 'chat-1@s.whatsapp.net';

  await repository.ensureAccount(websiteOne, client);
  await repository.ensureAccount(websiteTwo, client);
  await repository.ensureAccount(anotherOwner, client);
  await repository.ensureAccount(main, client);
  await repository.ensureConversation(websiteOne, { conversationJid: jid, kind: 'private' }, client);
  await repository.ensureConversation(websiteTwo, { conversationJid: jid, kind: 'private' }, client);
  await repository.ensureConversation(anotherOwner, { conversationJid: jid, kind: 'private' }, client);
  await repository.ensureConversation(main, { conversationJid: jid, kind: 'private' }, client);

  const message = {
    conversationJid: jid,
    messageId: 'wa-stable-id',
    sentAtMs: 1000,
    senderJid: 'sender@s.whatsapp.net',
    text: 'scoped data'
  };
  assert.deepEqual(await repository.insertMessage(websiteOne, message, client), { inserted: true });
  assert.deepEqual(await repository.insertMessage(websiteTwo, message, client), { inserted: true });
  assert.deepEqual(await repository.insertMessage(anotherOwner, message, client), { inserted: true });
  assert.deepEqual(await repository.insertMessage(main, message, client), { inserted: true });

  assert.equal((await repository.listMessages(websiteOne, { conversationJid: jid }, client)).length, 1);
  assert.equal((await repository.listMessages(websiteTwo, { conversationJid: jid }, client)).length, 1);
  assert.equal((await repository.listMessages(anotherOwner, { conversationJid: jid }, client)).length, 1);
  assert.equal((await repository.listMessages(main, { conversationJid: jid }, client)).length, 1);

  await assert.rejects(
    repository.listMessages(
      { ownerId: 'user-2', kind: 'website', numberId: 'number-b' },
      { conversationJid: jid },
      client
    ),
    { code: 'ACCOUNT_NOT_FOUND' }
  );
});

test('deduplicates message IDs per account and conversation, not across accounts', async () => {
  await runMigrations(client);
  const account = { ownerId: 'user-3', kind: 'website', numberId: 'number-c' };
  const jid = 'dedupe-chat@s.whatsapp.net';
  await repository.ensureAccount(account, client);
  await repository.ensureConversation(account, { conversationJid: jid, kind: 'private' }, client);

  const message = {
    conversationJid: jid,
    messageId: 'same-wa-id',
    sentAtMs: 2000,
    senderJid: 'sender@s.whatsapp.net'
  };
  assert.deepEqual(await repository.insertMessage(account, message, client), { inserted: true });
  assert.deepEqual(await repository.insertMessage(account, message, client), { inserted: false });
  assert.equal((await repository.listMessages(account, { conversationJid: jid }, client)).length, 1);

  const otherConversation = 'other-chat@s.whatsapp.net';
  await repository.ensureConversation(
    account,
    { conversationJid: otherConversation, kind: 'private' },
    client
  );
  assert.deepEqual(
    await repository.insertMessage(account, {
      ...message,
      conversationJid: otherConversation
    }, client),
    { inserted: true }
  );

  await assert.rejects(
    repository.insertMessage(account, {
      ...message,
      conversationJid: 'unknown-chat@s.whatsapp.net'
    }, client),
    { code: 'TURSO_DATABASE_ERROR' }
  );
});
