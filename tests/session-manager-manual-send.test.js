'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const firebasePath = require.resolve('../web/firebase-admin');
require.cache[firebasePath] = {
  id: firebasePath,
  filename: firebasePath,
  loaded: true,
  exports: { db: {} }
};

const { WhatsAppSessionManager } = require('../web/whatsapp/session-manager');

function makeSession({ connected = true, sendMessage } = {}) {
  const archived = [];
  const socket = {
    user: { id: '15550000000:1@s.whatsapp.net' },
    ws: { readyState: 1 },
    sendMessage: sendMessage || (async (chat, content) => ({
      key: { id: 'outbound-1', remoteJid: chat, fromMe: true },
      message: { conversation: content.text },
      messageTimestamp: 1800000000
    }))
  };
  return {
    status: connected ? 'connected' : 'disconnected',
    socket,
    stopping: false,
    memory: {
      observe: async (sock, message) => { archived.push(message); },
      storage: {
        getUserMessages: async () => archived.map((message) => ({
          id: message.id,
          text: message.text,
          fromMe: message.fromMe
        }))
      }
    },
    archived
  };
}

test('manual send reuses the selected connected account and archives the exact outgoing message', async () => {
  const manager = new WhatsAppSessionManager();
  const session = makeSession();
  manager.getUserSessions('owner-manual').set('number-a', session);
  const payload = {
    chat: '15550000001@s.whatsapp.net',
    text: '  Hello from the composer 👋\nSee you soon.  ',
    idempotencyKey: 'composer-send-request-0001'
  };

  const [first, duplicate] = await Promise.all([
    manager.sendManualMessage('owner-manual', 'number-a', payload),
    manager.sendManualMessage('owner-manual', 'number-a', payload)
  ]);
  assert.equal(first.status, 'sent');
  assert.equal(first.archived, true);
  assert.equal(first.text, payload.text);
  assert.deepEqual(duplicate, first);
  assert.equal(session.archived.length, 1);
  assert.equal(session.archived[0].fromMe, true);
  assert.equal(session.archived[0].text, payload.text);
  assert.equal(manager.isManualComposerEcho(session, {
    id: 'outbound-1',
    chat: payload.chat,
    text: payload.text,
    fromMe: true
  }), true);
  assert.equal(manager.isManualComposerEcho(session, {
    id: 'outbound-1',
    chat: payload.chat,
    text: payload.text,
    fromMe: true
  }), false);

  await assert.rejects(
    manager.sendManualMessage('owner-manual', 'number-a', {
      ...payload,
      text: 'Different content'
    }),
    { statusCode: 409 }
  );
});

test('manual send rejects disconnected sessions and does not send', async () => {
  const manager = new WhatsAppSessionManager();
  let sendCount = 0;
  const session = makeSession({
    connected: false,
    sendMessage: async () => { sendCount += 1; }
  });
  manager.getUserSessions('owner-disconnected').set('number-b', session);

  await assert.rejects(
    manager.sendManualMessage('owner-disconnected', 'number-b', {
      chat: '15550000002@s.whatsapp.net',
      text: 'Should not send',
      idempotencyKey: 'composer-send-request-0002'
    }),
    { statusCode: 503 }
  );
  assert.equal(sendCount, 0);
});

test('failed WhatsApp send is not archived or reported as sent', async () => {
  const manager = new WhatsAppSessionManager();
  const session = makeSession({
    sendMessage: async () => { throw new Error('socket unavailable'); }
  });
  manager.getUserSessions('owner-failure').set('number-c', session);
  await assert.rejects(
    manager.sendManualMessage('owner-failure', 'number-c', {
      chat: '15550000003@s.whatsapp.net',
      text: 'Delivery check',
      idempotencyKey: 'composer-send-request-0003'
    }),
    { statusCode: 502 }
  );
  assert.equal(session.archived.length, 0);
});

test('automatic replies use the same idempotent sending and archive path', async () => {
  const manager = new WhatsAppSessionManager();
  let sendCount = 0;
  let sendOptions;
  const session = makeSession({
    sendMessage: async (chat, content, options) => {
      sendCount += 1;
      sendOptions = options;
      return {
        key: { id: 'automatic-outbound-1', remoteJid: chat, fromMe: true },
        message: { conversation: content.text },
        messageTimestamp: 1800000000
      };
    }
  });
  manager.getUserSessions('owner-automatic').set('number-d', session);
  const payload = {
    chat: '15550000004@s.whatsapp.net',
    text: 'Automatic reply',
    sourceMessageId: 'incoming-1',
    quotedMessage: { key: { id: 'incoming-1' } }
  };

  const [first, duplicate] = await Promise.all([
    manager.sendAutomaticReply('owner-automatic', 'number-d', payload),
    manager.sendAutomaticReply('owner-automatic', 'number-d', payload)
  ]);
  assert.equal(first.status, 'sent');
  assert.equal(first.archived, true);
  assert.deepEqual(duplicate, first);
  assert.equal(sendCount, 1);
  assert.deepEqual(sendOptions, { quoted: payload.quotedMessage });
  assert.equal(session.archived[0].text, payload.text);
});

test('archive failures after WhatsApp accepts a message return sent with a warning', async () => {
  const manager = new WhatsAppSessionManager();
  const session = makeSession();
  session.memory.observe = async () => { throw new Error('archive unavailable'); };
  manager.getUserSessions('owner-archive-warning').set('number-e', session);

  const result = await manager.sendManualMessage('owner-archive-warning', 'number-e', {
    chat: '15550000005@s.whatsapp.net',
    text: 'WhatsApp accepted this message',
    idempotencyKey: 'composer-send-request-0005'
  });
  assert.equal(result.status, 'sent');
  assert.equal(result.archived, false);
  assert.match(result.warning, /archive record is not confirmed/);
});
