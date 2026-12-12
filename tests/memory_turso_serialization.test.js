'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const memory = require('../modules/memory');
const { getAccountId } = require('../lib/turso-repository');
const { timestampToMilliseconds } = require('../modules/memory/archive-record');

test('main memory instance uses the explicit main account identity', () => {
  const identity = { ownerId: 'main', kind: 'main', numberId: 'main' };
  assert.deepEqual(memory.accountIdentity, identity);
  assert.equal(memory.accountId, getAccountId(identity));
});

test('website memory instances use authenticated user and number identities', () => {
  const firstIdentity = {
    ownerId: 'firebase-user-1',
    kind: 'website',
    numberId: 'wa-number-a'
  };
  const secondIdentity = {
    ownerId: 'firebase-user-1',
    kind: 'website',
    numberId: 'wa-number-b'
  };
  const otherOwnerIdentity = {
    ownerId: 'firebase-user-2',
    kind: 'website',
    numberId: 'wa-number-a'
  };
  const first = memory.createInstance({ accountIdentity: firstIdentity });
  const second = memory.createInstance({ accountIdentity: secondIdentity });
  const otherOwner = memory.createInstance({ accountIdentity: otherOwnerIdentity });

  assert.equal(first.accountId, getAccountId(firstIdentity));
  assert.equal(second.accountId, getAccountId(secondIdentity));
  assert.equal(otherOwner.accountId, getAccountId(otherOwnerIdentity));
  assert.equal(new Set([first.accountId, second.accountId, otherOwner.accountId]).size, 3);
});

test('Turso serialization preserves message fields and WhatsApp timestamp', () => {
  const identity = { ownerId: 'main', kind: 'main', numberId: 'main' };
  const message = {
    id: 'wamid-stable',
    chat: 'group-1@g.us',
    sender: 'sender@s.whatsapp.net',
    type: 'imageMessage',
    text: 'caption with full text',
    fromMe: true,
    raw: { messageTimestamp: 1735689600 }
  };
  const record = memory.serializeForTurso(message, {
    links: ['https://example.test'],
    mediaInfo: { type: 'image', mimetype: 'image/jpeg' }
  }, {
    groupId: 'group-1@g.us',
    groupName: 'A group',
    mediaInfo: { type: 'image', filename: 'photo.jpg' }
  });

  assert.deepEqual(record, {
    accountId: getAccountId(identity),
    conversationJid: 'group-1@g.us',
    conversationKind: 'group',
    messageId: 'wamid-stable',
    sentAtMs: 1735689600000,
    senderJid: 'sender@s.whatsapp.net',
    messageType: 'imageMessage',
    text: 'caption with full text',
    fromMe: true,
    metadata: {
      links: ['https://example.test'],
      mediaInfo: { type: 'image', filename: 'photo.jpg' },
      groupId: 'group-1@g.us',
      groupName: 'A group'
    }
  });
});

test('timestamp conversion handles missing, invalid, Long-like, and millisecond values', () => {
  assert.equal(timestampToMilliseconds(undefined), null);
  assert.equal(timestampToMilliseconds('not-a-timestamp'), null);
  assert.equal(timestampToMilliseconds(-1), null);
  assert.equal(timestampToMilliseconds({ toNumber: () => 1735689600 }), 1735689600000);
  assert.equal(timestampToMilliseconds(1735689600000), 1735689600000);
  assert.equal(timestampToMilliseconds('2025-01-01T00:00:00.000Z'), 1735689600000);
});

test('missing WhatsApp timestamp stays null rather than using ingestion time', () => {
  const record = memory.serializeForTurso({
    id: 'message-without-time',
    chat: 'chat@s.whatsapp.net',
    sender: 'sender@s.whatsapp.net',
    type: 'conversation',
    text: 'hello',
    fromMe: false,
    raw: {}
  }, {}, { timestamp: Date.now() });

  assert.equal(record.sentAtMs, null);
  assert.equal(record.messageId, 'message-without-time');
});
