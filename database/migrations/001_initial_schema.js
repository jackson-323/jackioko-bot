'use strict';

module.exports = {
  version: 1,
  name: 'initial_account_scoped_schema',
  statements: [
    `CREATE TABLE accounts (
      account_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'website')),
      number_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (owner_id, kind, number_id),
      CHECK (
        (kind = 'main' AND owner_id = 'main' AND number_id = 'main')
        OR
        (kind = 'website' AND length(owner_id) > 0 AND length(number_id) > 0)
      )
    )`,
    `CREATE TABLE conversations (
      account_id TEXT NOT NULL,
      conversation_jid TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('private', 'group')),
      display_name TEXT,
      latest_message_at INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, conversation_jid),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    `CREATE TABLE contacts (
      account_id TEXT NOT NULL,
      jid TEXT NOT NULL,
      phone_number TEXT,
      display_name TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, jid),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    `CREATE TABLE groups (
      account_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      display_name TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, group_jid),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    `CREATE TABLE group_participants (
      account_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      participant_jid TEXT NOT NULL,
      display_name TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, group_jid, participant_jid),
      FOREIGN KEY (account_id, group_jid)
        REFERENCES groups(account_id, group_jid)
    )`,
    `CREATE TABLE messages (
      account_id TEXT NOT NULL,
      conversation_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sent_at_ms INTEGER NOT NULL,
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
    `CREATE TABLE media (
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
        REFERENCES messages(account_id, conversation_jid, message_id),
      CHECK (size_bytes IS NULL OR size_bytes >= 0)
    )`,
    `CREATE TABLE style_profiles (
      account_id TEXT PRIMARY KEY,
      profile_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    `CREATE TABLE training_examples (
      account_id TEXT NOT NULL,
      example_id TEXT NOT NULL,
      situation TEXT NOT NULL,
      incoming_message TEXT NOT NULL,
      desired_response TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, example_id),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    `CREATE TABLE reply_delay_settings (
      account_id TEXT PRIMARY KEY,
      min_delay_ms INTEGER NOT NULL DEFAULT 45000 CHECK (min_delay_ms >= 45000),
      max_delay_ms INTEGER NOT NULL DEFAULT 65000,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id),
      CHECK (max_delay_ms >= min_delay_ms)
    )`,
    `CREATE TABLE migration_runs (
      run_id TEXT PRIMARY KEY,
      account_id TEXT,
      source_path TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
      records_total INTEGER NOT NULL DEFAULT 0 CHECK (records_total >= 0),
      records_succeeded INTEGER NOT NULL DEFAULT 0 CHECK (records_succeeded >= 0),
      records_failed INTEGER NOT NULL DEFAULT 0 CHECK (records_failed >= 0),
      error_summary TEXT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      UNIQUE (account_id, source_fingerprint),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id)
    )`,
    'CREATE INDEX idx_conversations_latest ON conversations(account_id, latest_message_at DESC)',
    'CREATE INDEX idx_contacts_name ON contacts(account_id, display_name COLLATE NOCASE)',
    'CREATE INDEX idx_groups_name ON groups(account_id, display_name COLLATE NOCASE)',
    'CREATE INDEX idx_group_participants_member ON group_participants(account_id, participant_jid)',
    'CREATE INDEX idx_messages_account_time ON messages(account_id, sent_at_ms DESC, message_id)',
    'CREATE INDEX idx_messages_sender_time ON messages(account_id, sender_jid, sent_at_ms DESC)',
    'CREATE INDEX idx_media_message ON media(account_id, conversation_jid, message_id)',
    'CREATE UNIQUE INDEX idx_media_object ON media(account_id, storage_provider, storage_key) WHERE storage_key IS NOT NULL',
    'CREATE INDEX idx_training_enabled ON training_examples(account_id, enabled)',
    'CREATE INDEX idx_migration_source ON migration_runs(account_id, source_fingerprint)'
  ]
};
