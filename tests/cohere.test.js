const assert = require('node:assert/strict');
const test = require('node:test');

const databasePath = require.resolve('../lib/database');
const loggerPath = require.resolve('../lib/logger');
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: { readJson: () => ({ prefix: '.' }) }
};
require.cache[loggerPath] = {
  id: loggerPath,
  filename: loggerPath,
  loaded: true,
  exports: { logInfo: () => {} }
};

const { replyToIncoming } = require('../lib/cohere');

function makeMessage({
  id,
  chat = '15550000001@s.whatsapp.net',
  text = 'Hello',
  type = 'conversation',
  fromMe = false,
  mentions = []
}) {
  return {
    id,
    chat,
    sender: '15550000002@s.whatsapp.net',
    text,
    type,
    fromMe,
    mentions,
    raw: { key: { id, remoteJid: chat }, messageTimestamp: 1 }
  };
}

test('Cohere replies are deduplicated and retain isolated scoped history', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.COHERE_API_KEY;
  const requests = [];
  const sent = [];
  const sock = {
    user: { id: '15559999999:1@s.whatsapp.net' },
    sendMessage: async (...args) => sent.push(args)
  };

  process.env.COHERE_API_KEY = 'test-key';
  global.fetch = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        message: { content: [{ type: 'text', text: `reply-${requests.length}` }] }
      })
    };
  };

  try {
    const first = makeMessage({ id: 'private-1' });
    const firstReply = replyToIncoming(sock, first, { scope: 'main' });
    const duplicateInFlight = replyToIncoming(sock, first, { scope: 'main' });
    assert.equal(await firstReply, true);
    assert.equal(await duplicateInFlight, true);
    assert.equal(await replyToIncoming(sock, first, { scope: 'main' }), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.cohere.com/v2/chat');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-key');
    assert.equal(requests[0].body.model, 'command-a-03-2025');

    await replyToIncoming(sock, makeMessage({ id: 'private-2', text: 'Follow up' }), {
      scope: 'main'
    });
    assert.deepEqual(
      requests[1].body.messages.map(({ role }) => role),
      ['system', 'user', 'assistant', 'user']
    );

    await replyToIncoming(sock, makeMessage({
      id: 'different-chat',
      chat: '15550000003@s.whatsapp.net'
    }), { scope: 'main' });
    assert.deepEqual(
      requests[2].body.messages.map(({ role }) => role),
      ['system', 'user']
    );

    await replyToIncoming(sock, makeMessage({ id: 'web-1' }), {
      scope: 'web:user:number'
    });
    assert.deepEqual(
      requests[3].body.messages.map(({ role }) => role),
      ['system', 'user']
    );

    await replyToIncoming(sock, makeMessage({ id: 'web-other-number' }), {
      scope: 'web:user:other-number'
    });
    assert.deepEqual(
      requests[4].body.messages.map(({ role }) => role),
      ['system', 'user']
    );

    const requestCount = requests.length;
    for (const skipped of [
      makeMessage({ id: 'own', fromMe: true }),
      makeMessage({ id: 'command', text: '.menu' }),
      makeMessage({ id: 'image', type: 'imageMessage' }),
      makeMessage({ id: 'status', chat: 'status@broadcast' }),
      makeMessage({ id: 'group-no-mention', chat: '123@g.us' })
    ]) {
      assert.equal(await replyToIncoming(sock, skipped, { scope: 'main' }), false);
    }

    const groupMention = makeMessage({
      id: 'group-mentioned',
      chat: '123@g.us',
      mentions: ['15559999999@s.whatsapp.net']
    });
    assert.equal(await replyToIncoming(sock, groupMention, { scope: 'main' }), true);
    assert.equal(requests.length, requestCount + 1);
    assert.equal(sent.length, 6);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
    else process.env.COHERE_API_KEY = originalApiKey;
  }
});
