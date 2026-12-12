'use strict';

const { getClient, safeDatabaseError } = require('./turso');

class RepositoryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TursoRepositoryError';
    this.code = code;
  }
}

function normalizeIdentity({ ownerId, kind, numberId }) {
  const normalized = {
    ownerId: String(ownerId || '').trim(),
    kind: String(kind || ''),
    numberId: String(numberId || '').trim()
  };

  if (!normalized.ownerId || !normalized.numberId) {
    throw new RepositoryError('A database account identity is required.', 'INVALID_ACCOUNT');
  }
  if (!['main', 'website'].includes(normalized.kind)) {
    throw new RepositoryError('Unsupported database account kind.', 'INVALID_ACCOUNT');
  }
  if (
    normalized.kind === 'main' &&
    (normalized.ownerId !== 'main' || normalized.numberId !== 'main')
  ) {
    throw new RepositoryError('Invalid main bot account identity.', 'INVALID_ACCOUNT');
  }
  if (normalized.kind === 'website' && normalized.ownerId === 'main') {
    throw new RepositoryError('Website accounts require a website owner ID.', 'INVALID_ACCOUNT');
  }

  return normalized;
}

function getAccountId(identity) {
  const account = normalizeIdentity(identity);
  if (account.kind === 'main') return 'main';
  return `web:${Buffer.from(JSON.stringify([account.ownerId, account.numberId])).toString('base64url')}`;
}

async function ensureAccount(identity, client = getClient()) {
  const account = normalizeIdentity(identity);
  const accountId = getAccountId(account);
  try {
    await client.execute({
      sql: `INSERT INTO accounts (account_id, owner_id, kind, number_id)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id) DO NOTHING`,
      args: [accountId, account.ownerId, account.kind, account.numberId]
    });

    const result = await client.execute({
      sql: `SELECT account_id, owner_id, kind, number_id
        FROM accounts
        WHERE account_id = ?`,
      args: [accountId]
    });
    const row = result.rows[0];
    if (
      !row ||
      row.owner_id !== account.ownerId ||
      row.kind !== account.kind ||
      row.number_id !== account.numberId
    ) {
      throw new RepositoryError(
        'The account identifier is already assigned to a different owner.',
        'ACCOUNT_IDENTITY_CONFLICT'
      );
    }
    return row;
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to create or verify database account', error);
  }
}

async function resolveOwnedAccountId(identity, client) {
  const account = normalizeIdentity(identity);
  const accountId = getAccountId(account);
  const result = await client.execute({
    sql: `SELECT account_id
      FROM accounts
      WHERE account_id = ? AND owner_id = ? AND kind = ? AND number_id = ?`,
    args: [accountId, account.ownerId, account.kind, account.numberId]
  });
  if (!result.rows.length) {
    throw new RepositoryError('Database account not found for this owner.', 'ACCOUNT_NOT_FOUND');
  }
  return accountId;
}

async function ensureConversation(identity, {
  conversationJid,
  kind,
  displayName = null
}, client = getClient()) {
  if (!conversationJid || !['private', 'group'].includes(kind)) {
    throw new RepositoryError('A valid conversation identifier and kind are required.', 'INVALID_CONVERSATION');
  }

  try {
    const accountId = await resolveOwnedAccountId(identity, client);
    await client.execute({
      sql: `INSERT INTO conversations (
          account_id, conversation_jid, kind, display_name
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_jid) DO UPDATE SET
          kind = excluded.kind,
          display_name = COALESCE(excluded.display_name, conversations.display_name),
          updated_at = CURRENT_TIMESTAMP`,
      args: [accountId, conversationJid, kind, displayName]
    });
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to store conversation metadata', error);
  }
}

async function insertMessage(identity, {
  conversationJid,
  messageId,
  sentAtMs,
  senderJid,
  messageType = 'conversation',
  text = null,
  fromMe = false,
  metadata = {}
}, client = getClient()) {
  if (
    !conversationJid ||
    typeof messageId !== 'string' ||
    !messageId.trim() ||
    !Number.isSafeInteger(Number(sentAtMs)) ||
    !senderJid ||
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    throw new RepositoryError('Message data is incomplete or invalid.', 'INVALID_MESSAGE');
  }

  let metadataJson;
  try {
    metadataJson = JSON.stringify(metadata);
  } catch (error) {
    throw new RepositoryError('Message metadata must be JSON serializable.', 'INVALID_MESSAGE');
  }

  try {
    const accountId = await resolveOwnedAccountId(identity, client);
    const result = await client.execute({
      sql: `INSERT INTO messages (
          account_id, conversation_jid, message_id, sent_at_ms,
          sender_jid, message_type, text, from_me, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_jid, message_id) DO NOTHING`,
      args: [
        accountId,
        conversationJid,
        messageId,
        Number(sentAtMs),
        senderJid,
        messageType,
        text,
        fromMe ? 1 : 0,
        metadataJson
      ]
    });
    return { inserted: Number(result.rowsAffected) === 1 };
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to insert message', error);
  }
}

async function archiveMessage(identity, {
  conversationJid,
  conversationKind,
  displayName = null,
  messageId,
  sentAtMs = null,
  senderJid,
  messageType,
  text = null,
  fromMe,
  metadata = {}
}, client = getClient()) {
  if (
    typeof conversationJid !== 'string' ||
    !conversationJid.trim() ||
    !['private', 'group'].includes(conversationKind) ||
    (displayName !== null && typeof displayName !== 'string') ||
    typeof messageId !== 'string' ||
    !messageId.trim() ||
    (sentAtMs !== null && (!Number.isSafeInteger(sentAtMs) || sentAtMs < 0)) ||
    typeof senderJid !== 'string' ||
    !senderJid.trim() ||
    typeof messageType !== 'string' ||
    !messageType.trim() ||
    (text !== null && typeof text !== 'string') ||
    typeof fromMe !== 'boolean' ||
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    throw new RepositoryError('Archive message data is incomplete or invalid.', 'INVALID_MESSAGE');
  }

  let metadataJson;
  try {
    metadataJson = JSON.stringify(metadata);
  } catch (error) {
    throw new RepositoryError('Message metadata must be JSON serializable.', 'INVALID_MESSAGE');
  }
  if (metadataJson === undefined) {
    throw new RepositoryError('Message metadata must be JSON serializable.', 'INVALID_MESSAGE');
  }

  const account = normalizeIdentity(identity);
  const accountId = getAccountId(account);
  let transaction;

  try {
    transaction = await client.transaction('write');
    await transaction.execute({
      sql: `INSERT INTO accounts (account_id, owner_id, kind, number_id)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id) DO NOTHING`,
      args: [accountId, account.ownerId, account.kind, account.numberId]
    });

    const accountResult = await transaction.execute({
      sql: `SELECT owner_id, kind, number_id
        FROM accounts
        WHERE account_id = ?`,
      args: [accountId]
    });
    const accountRow = accountResult.rows[0];
    if (
      !accountRow ||
      accountRow.owner_id !== account.ownerId ||
      accountRow.kind !== account.kind ||
      accountRow.number_id !== account.numberId
    ) {
      throw new RepositoryError(
        'The account identifier is already assigned to a different owner.',
        'ACCOUNT_IDENTITY_CONFLICT'
      );
    }

    await transaction.execute({
      sql: `INSERT INTO conversations (
          account_id, conversation_jid, kind, display_name
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_jid) DO UPDATE SET
          kind = excluded.kind,
          display_name = COALESCE(excluded.display_name, conversations.display_name),
          updated_at = CURRENT_TIMESTAMP`,
      args: [accountId, conversationJid, conversationKind, displayName]
    });

    const insertResult = await transaction.execute({
      sql: `INSERT INTO messages (
          account_id, conversation_jid, message_id, sent_at_ms,
          sender_jid, message_type, text, from_me, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_jid, message_id) DO NOTHING`,
      args: [
        accountId,
        conversationJid,
        messageId,
        sentAtMs,
        senderJid,
        messageType,
        text,
        fromMe ? 1 : 0,
        metadataJson
      ]
    });

    const inserted = Number(insertResult.rowsAffected) === 1;
    if (inserted && sentAtMs !== null) {
      await transaction.execute({
        sql: `UPDATE conversations SET
            latest_message_at = CASE
              WHEN latest_message_at IS NULL OR latest_message_at < ?
              THEN ?
              ELSE latest_message_at
            END,
            updated_at = CURRENT_TIMESTAMP
          WHERE account_id = ? AND conversation_jid = ?`,
        args: [sentAtMs, sentAtMs, accountId, conversationJid]
      });
    }

    await transaction.commit();
    return {
      inserted,
      duplicate: !inserted,
      accountId,
      conversationJid,
      messageId
    };
  } catch (error) {
    if (transaction) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'Archive write failed and its transaction could not be rolled back.'
        );
      }
    }
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to atomically archive message', error);
  }
}

async function listArchiveMessages(identity, {
  page = 1,
  limit = 50,
  search = '',
  sender = null,
  chat = null,
  fromMs = null,
  toMs = null
} = {}, client = getClient()) {
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    typeof search !== 'string' ||
    (sender !== null && typeof sender !== 'string') ||
    (chat !== null && typeof chat !== 'string') ||
    (fromMs !== null && !Number.isSafeInteger(fromMs)) ||
    (toMs !== null && !Number.isSafeInteger(toMs))
  ) {
    throw new RepositoryError('Archive page filters are invalid.', 'INVALID_PAGE');
  }

  try {
    const accountId = await resolveOwnedAccountId(identity, client);
    const clauses = ['account_id = ?'];
    const args = [accountId];

    if (search) {
      clauses.push("instr(lower(COALESCE(text, '')), lower(?)) > 0");
      args.push(search);
    }
    if (sender !== null) {
      clauses.push('sender_jid = ?');
      args.push(sender);
    }
    if (chat !== null) {
      clauses.push('conversation_jid = ?');
      args.push(chat);
    }
    if (fromMs !== null) {
      clauses.push('sent_at_ms >= ?');
      args.push(fromMs);
    }
    if (toMs !== null) {
      clauses.push('sent_at_ms <= ?');
      args.push(toMs);
    }

    const result = await client.execute({
      sql: `SELECT message_id, conversation_jid, sent_at_ms, sender_jid,
          message_type, text, from_me, metadata_json, created_at
        FROM messages
        WHERE ${clauses.join(' AND ')}
        ORDER BY sent_at_ms IS NULL ASC, sent_at_ms DESC, message_id DESC
        LIMIT ? OFFSET ?`,
      args: [...args, limit + 1, (page - 1) * limit]
    });

    return {
      rows: result.rows.slice(0, limit),
      hasMore: result.rows.length > limit
    };
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to list account archive messages', error);
  }
}

async function countArchiveMessages(identity, client = getClient()) {
  try {
    const accountId = await resolveOwnedAccountId(identity, client);
    const result = await client.execute({
      sql: 'SELECT COUNT(*) AS message_count FROM messages WHERE account_id = ?',
      args: [accountId]
    });
    return Number(result.rows[0]?.message_count || 0);
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to count account archive messages', error);
  }
}

async function listMessages(identity, {
  conversationJid,
  beforeMs = null,
  limit = 50
}, client = getClient()) {
  if (
    !conversationJid ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (beforeMs !== null && !Number.isSafeInteger(Number(beforeMs)))
  ) {
    throw new RepositoryError('Message page filters are invalid.', 'INVALID_PAGE');
  }

  try {
    const accountId = await resolveOwnedAccountId(identity, client);
    const query = beforeMs === null
      ? {
          sql: `SELECT message_id, conversation_jid, sent_at_ms, sender_jid,
              message_type, text, from_me, metadata_json
            FROM messages
            WHERE account_id = ? AND conversation_jid = ?
            ORDER BY sent_at_ms DESC, message_id DESC
            LIMIT ?`,
          args: [accountId, conversationJid, limit]
        }
      : {
          sql: `SELECT message_id, conversation_jid, sent_at_ms, sender_jid,
              message_type, text, from_me, metadata_json
            FROM messages
            WHERE account_id = ? AND conversation_jid = ? AND sent_at_ms < ?
            ORDER BY sent_at_ms DESC, message_id DESC
            LIMIT ?`,
          args: [accountId, conversationJid, Number(beforeMs), limit]
        };
    const result = await client.execute(query);
    return result.rows;
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    throw safeDatabaseError('Unable to list account messages', error);
  }
}

module.exports = {
  getAccountId,
  ensureAccount,
  ensureConversation,
  insertMessage,
  archiveMessage,
  listArchiveMessages,
  countArchiveMessages,
  listMessages,
  RepositoryError
};
