'use strict';

module.exports = {
  version: 2,
  name: 'allow_missing_message_timestamps',
  statements: [
    `CREATE TABLE messages_replacement (
      account_id TEXT NOT NULL,
      conversation_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sent_at_ms INTEGER,
      sender_jid TEXT NOT NULL,
      message_type TEXT NOT NULL,
      text TEXT,
      from_me INTEGER NOT NULL CHECK (from_me IN (0, 1)),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, conversation_jid, message_id),
      FOREIGN KEY (account_id, conversation_jid)
        REFERENCES conversations(account_id, conversation_jid)
    )`,
    `INSERT INTO messages_replacement (
      account_id, conversation_jid, message_id, sent_at_ms,
      sender_jid, message_type, text, from_me, metadata_json, created_at
    )
    SELECT
      account_id, conversation_jid, message_id, sent_at_ms,
      sender_jid, message_type, text, from_me, metadata_json, created_at
    FROM messages`,
    `CREATE TABLE media_replacement (
      account_id TEXT NOT NULL,
      media_id TEXT NOT NULL,
      conversation_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      media_type TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER,
      filename TEXT,
      storage_provider TEXT,
      storage_key TEXT,
      availability TEXT NOT NULL DEFAULT 'pending'
        CHECK (availability IN ('pending', 'available', 'unavailable')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, media_id),
      FOREIGN KEY (account_id, conversation_jid, message_id)
        REFERENCES messages_replacement(account_id, conversation_jid, message_id),
      CHECK (size_bytes IS NULL OR size_bytes >= 0)
    )`,
    `INSERT INTO media_replacement (
      account_id, media_id, conversation_jid, message_id, media_type,
      mime_type, size_bytes, filename, storage_provider, storage_key,
      availability, created_at
    )
    SELECT
      account_id, media_id, conversation_jid, message_id, media_type,
      mime_type, size_bytes, filename, storage_provider, storage_key,
      availability, created_at
    FROM media`,
    'DROP TABLE media',
    'DROP TABLE messages',
    'ALTER TABLE messages_replacement RENAME TO messages',
    'ALTER TABLE media_replacement RENAME TO media',
    'CREATE INDEX idx_messages_account_time ON messages(account_id, sent_at_ms DESC, message_id)',
    'CREATE INDEX idx_messages_sender_time ON messages(account_id, sender_jid, sent_at_ms DESC)',
    'CREATE INDEX idx_media_message ON media(account_id, conversation_jid, message_id)',
    'CREATE UNIQUE INDEX idx_media_object ON media(account_id, storage_provider, storage_key) WHERE storage_key IS NOT NULL'
  ]
};
