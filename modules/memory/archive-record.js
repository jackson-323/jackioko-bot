'use strict';

const { getAccountId } = require('../../lib/turso-repository');

const ARCHIVE_FIELDS = new Set([
  'id',
  'timestamp',
  'sender',
  'chat',
  'messageType',
  'text',
  'fromMe'
]);
const MAX_DATE_MS = 8640000000000000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function timestampToMilliseconds(value) {
  let timestamp;
  let isMilliseconds = false;

  if (value instanceof Date) {
    timestamp = value.getTime();
    isMilliseconds = true;
  } else if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_SAFE_BIGINT) return null;
    timestamp = Number(value);
  } else if (value && typeof value.toNumber === 'function') {
    try {
      timestamp = value.toNumber();
    } catch (error) {
      return null;
    }
  } else if (typeof value === 'number') {
    timestamp = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) {
      timestamp = Number(text);
    } else {
      timestamp = Date.parse(text);
      isMilliseconds = true;
    }
  } else {
    return null;
  }

  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return null;
  const milliseconds = isMilliseconds || timestamp >= 100000000000
    ? timestamp
    : timestamp * 1000;

  return Number.isSafeInteger(milliseconds) && milliseconds <= MAX_DATE_MS
    ? milliseconds
    : null;
}

function collectMetadata(...sources) {
  const metadata = {};
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (ARCHIVE_FIELDS.has(key) || key === 'raw' || value === undefined) continue;
      metadata[key] = value;
    }
  }
  return metadata;
}

function getConversationKind(conversationJid) {
  if (typeof conversationJid !== 'string') return null;
  if (conversationJid.endsWith('@g.us')) return 'group';
  if (/@(?:s\.whatsapp\.net|lid)$/.test(conversationJid)) return 'private';
  return null;
}

function serializeArchiveRecord(identity, message, extractedData = {}, storedMessage = {}) {
  if (!message || typeof message !== 'object') {
    throw new TypeError('A serialized WhatsApp message is required.');
  }

  return {
    accountId: getAccountId(identity),
    conversationJid: message.chat ?? null,
    conversationKind: getConversationKind(message.chat),
    messageId: message.id ?? null,
    sentAtMs: timestampToMilliseconds(message.raw?.messageTimestamp),
    senderJid: message.sender ?? null,
    messageType: message.type ?? null,
    text: typeof message.text === 'string'
      ? message.text
      : (typeof extractedData.text === 'string' ? extractedData.text : null),
    fromMe: typeof message.fromMe === 'boolean' ? message.fromMe : null,
    metadata: collectMetadata(extractedData, storedMessage)
  };
}

module.exports = { serializeArchiveRecord, timestampToMilliseconds };
