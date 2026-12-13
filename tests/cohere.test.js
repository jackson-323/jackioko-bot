const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const originalMinDelay = process.env.COHERE_MIN_REPLY_DELAY_MS;
const originalMaxDelay = process.env.COHERE_MAX_REPLY_DELAY_MS;
const originalStylePath = process.env.COHERE_STYLE_PROFILE_FILE;
const originalTrainingPath = process.env.JACKIOKO_TRAINING_FILE;
const originalAiSettingsPath = process.env.JACKIOKO_AI_SETTINGS_FILE;
const originalOverridesPath = process.env.JACKIOKO_REPLY_OVERRIDES_FILE;
const profilePath = path.join(os.tmpdir(), `cohere-service-test-${process.pid}.json`);
const trainingPath = path.join(os.tmpdir(), `cohere-training-test-${process.pid}.json`);
const aiSettingsPath = path.join(os.tmpdir(), `cohere-ai-settings-test-${process.pid}.json`);
const overridesPath = path.join(os.tmpdir(), `cohere-overrides-test-${process.pid}.json`);
process.env.COHERE_MIN_REPLY_DELAY_MS = '45000';
process.env.COHERE_MAX_REPLY_DELAY_MS = '65000';
process.env.COHERE_STYLE_PROFILE_FILE = profilePath;
process.env.JACKIOKO_TRAINING_FILE = trainingPath;
process.env.JACKIOKO_AI_SETTINGS_FILE = aiSettingsPath;
process.env.JACKIOKO_REPLY_OVERRIDES_FILE = overridesPath;

const databasePath = require.resolve('../lib/database');
const loggerPath = require.resolve('../lib/logger');
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: { readJson: () => ({ prefix: '.' }), updateJson: () => {} }
};
require.cache[loggerPath] = {
  id: loggerPath,
  filename: loggerPath,
  loaded: true,
  exports: { logInfo: () => {}, logError: () => {}, logCommand: () => {} }
};

const {
  replyToIncoming,
  sendPreparedReply,
  generateDraft,
  cancelPendingReplies,
  isEligible,
  isConversationOnCooldown,
  rememberConversationReply,
  startTyping,
  splitReplyMessages
} = require('../lib/cohere');
const cohereStyle = require('../lib/cohere-style');
const accountAiSettings = require('../modules/account-ai-settings');
const replyOverrides = require('../modules/manual-reply-overrides');
const training = require('../modules/training');
if (originalMinDelay === undefined) delete process.env.COHERE_MIN_REPLY_DELAY_MS;
else process.env.COHERE_MIN_REPLY_DELAY_MS = originalMinDelay;
if (originalMaxDelay === undefined) delete process.env.COHERE_MAX_REPLY_DELAY_MS;
else process.env.COHERE_MAX_REPLY_DELAY_MS = originalMaxDelay;
if (originalStylePath === undefined) delete process.env.COHERE_STYLE_PROFILE_FILE;
else process.env.COHERE_STYLE_PROFILE_FILE = originalStylePath;
if (originalTrainingPath === undefined) delete process.env.JACKIOKO_TRAINING_FILE;
else process.env.JACKIOKO_TRAINING_FILE = originalTrainingPath;
if (originalAiSettingsPath === undefined) delete process.env.JACKIOKO_AI_SETTINGS_FILE;
else process.env.JACKIOKO_AI_SETTINGS_FILE = originalAiSettingsPath;
if (originalOverridesPath === undefined) delete process.env.JACKIOKO_REPLY_OVERRIDES_FILE;
else process.env.JACKIOKO_REPLY_OVERRIDES_FILE = originalOverridesPath;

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

function createClock() {
  let now = Date.now();
  let nextId = 0;
  const timers = new Map();
  const originalNow = Date.now;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;

  Date.now = () => now;
  global.setTimeout = (callback, delay, ...args) => {
    const timer = { id: ++nextId, callback, args, dueAt: now + delay, delay };
    timers.set(timer.id, timer);
    return timer.id;
  };
  global.clearTimeout = (id) => timers.delete(id);

  return {
    timers,
    now: () => now,
    advance(milliseconds) {
      now += milliseconds;
      while (true) {
        const due = [...timers.values()]
          .filter((timer) => timer.dueAt <= now)
          .sort((left, right) => left.dueAt - right.dueAt)[0];
        if (!due) return;
        timers.delete(due.id);
        due.callback(...due.args);
      }
    },
    restore() {
      Date.now = originalNow;
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

async function flushTasks() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await flushMicrotasks();
  }
}

test('Cohere waits, keeps conversations independent, and deduplicates queued messages', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.COHERE_API_KEY;
  const requests = [];
  const sent = [];
  const clock = createClock();
  const sock = {
    user: { id: '15559999999:1@s.whatsapp.net' },
    ws: { readyState: 1 },
    sendMessage: async (...args) => {
      sent.push(args);
      return { key: { id: `out-${sent.length}` } };
    }
  };

  process.env.COHERE_API_KEY = 'test-key';
  global.fetch = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        message: { content: [{ type: 'text', text: `reply-${requests.length}` }] }
      })
    };
  };

  try {
    await cohereStyle.observeMessage(sock, makeMessage({
      id: 'owner-style',
      text: 'hey, thanks!',
      fromMe: true
    }), 'main');

    const first = makeMessage({ id: 'private-1' });
    const firstReply = replyToIncoming(sock, first, { scope: 'main' });
    const duplicateInFlight = replyToIncoming(sock, first, { scope: 'main' });
    const otherConversation = replyToIncoming(
      sock,
      makeMessage({ id: 'private-other', chat: '15550000003@s.whatsapp.net' }),
      { scope: 'main' }
    );
    await flushTasks();

    const initialTimers = [...clock.timers.values()];
    assert.equal(initialTimers.length, 2);
    for (const timer of initialTimers) {
      assert.ok(timer.delay >= 45000 && timer.delay <= 65000);
    }
    clock.advance(44999);
    await flushTasks();
    assert.equal(requests.length, 0);
    assert.equal(sent.length, 0);

    const lastDueAt = Math.max(...initialTimers.map((timer) => timer.dueAt));
    clock.advance(lastDueAt - clock.now());
    await flushTasks();
    assert.equal(await firstReply, true);
    assert.equal(await duplicateInFlight, true);
    assert.equal(await otherConversation, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'https://api.cohere.com/v2/chat');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-key');
    assert.equal(requests[0].body.model, 'command-a-03-2025');
    assert.match(requests[0].body.messages[0].content, /manually sent messages/);
    assert.equal(sent.length, 2);
    assert.equal(await replyToIncoming(sock, first, { scope: 'main' }), false);

    const followUp = replyToIncoming(
      sock,
      makeMessage({ id: 'private-follow-up', text: 'How do I reset my password?' }),
      { scope: 'main' }
    );
    await fs.writeFile(trainingPath, JSON.stringify({
      [training.safeScope('main')]: {
        example: {
          id: 'example',
          status: 'approved',
          original: 'How do I reset my password?',
          preferred: 'Use the reset link in account settings.'
        }
      }
    }));
    await flushTasks();
    const followUpTimer = [...clock.timers.values()][0];
    assert.ok(followUpTimer.delay >= 45000);
    clock.advance(44999);
    await flushTasks();
    assert.equal(requests.length, 2);
    clock.advance(followUpTimer.dueAt - clock.now());
    await flushMicrotasks();
    assert.equal(await followUp, true);
    assert.match(requests[2].body.messages[0].content, /Use the reset link in account settings/);
    assert.deepEqual(
      requests[2].body.messages.map(({ role }) => role),
      ['system', 'user', 'assistant', 'user']
    );

    const webReply = replyToIncoming(sock, makeMessage({ id: 'web-1' }), {
      scope: JSON.stringify(['web', 'user-1', 'number-1'])
    });

    test('reply controls enforce account automation, scopes, cooldown, and typing lifecycle', async () => {
      const sock = {
        user: { id: '15559999999:1@s.whatsapp.net' },
        sendPresenceUpdate: async (status, chat) => presence.push([status, chat])
      };
      const presence = [];
      const mainScope = 'control-main';
      const otherScope = 'control-other';
      const accountAiSettings = require('../modules/account-ai-settings');

      const original = accountAiSettings.get(mainScope);
      const message = makeMessage({ id: 'policy-message' });
      assert.equal(isEligible(sock, message, original), true);

      const restricted = await accountAiSettings.set(mainScope, {
        automation: {
          autoReplies: false,
          ignoredContacts: [message.sender],
          conversationCooldownSeconds: 30
        }
      });
      assert.equal(isEligible(sock, message, restricted), false);
      assert.equal(accountAiSettings.get(otherScope).automation.autoReplies, true);

      const privateDisabled = await accountAiSettings.set(mainScope, {
        automation: { autoReplies: true, privateChats: false }
      });
      assert.equal(isEligible(sock, message, privateDisabled), false);

      const groupSettings = await accountAiSettings.set(mainScope, {
        automation: { privateChats: true, groupChats: false }
      });
      const group = makeMessage({
        id: 'policy-group',
        chat: '120363000000000000@g.us',
        mentions: ['15559999999@s.whatsapp.net']
      });
      assert.equal(isEligible(sock, group, groupSettings), false);
      assert.equal(isEligible(sock, makeMessage({ id: 'status', chat: 'status@broadcast' }), groupSettings), false);
      assert.equal(isEligible(sock, makeMessage({ id: 'unsupported', type: 'imageMessage' }), groupSettings), false);

      rememberConversationReply(mainScope, message.chat, 100000);
      assert.equal(isConversationOnCooldown(mainScope, message.chat, groupSettings, 110000), true);
      assert.equal(isConversationOnCooldown(otherScope, message.chat, groupSettings, 110000), false);

      const clock = createClock();
      try {
        const stop = startTyping(sock, message.chat, {
          timing: { typingIndicator: true, typingDurationSeconds: 2 }
        });
        await flushMicrotasks();
        assert.deepEqual(presence, [['composing', message.chat]]);
        clock.advance(2000);
        await flushMicrotasks();
        stop();
        await flushMicrotasks();
        assert.deepEqual(presence, [
          ['composing', message.chat],
          ['paused', message.chat]
        ]);
      } finally {
        clock.restore();
      }
      assert.deepEqual(splitReplyMessages('First part.\n\nFollow-up part.'), ['First part.', 'Follow-up part.']);
    });

    test('configured delay is applied before automatic sends and between follow-up parts', async () => {
      const originalFetch = global.fetch;
      const originalApiKey = process.env.COHERE_API_KEY;
      const clock = createClock();
      const sent = [];
      const scope = 'timing-live-test';
      const sock = {
        user: { id: '15559999999:1@s.whatsapp.net' },
        ws: { readyState: 1 },
        sendMessage: async (...args) => { sent.push(args); },
        sendPresenceUpdate: async () => {}
      };
      await accountAiSettings.set(scope, {
        timing: {
          minimumDelaySeconds: 0.1,
          maximumDelaySeconds: 0.3,
          randomDelay: false,
          typingIndicator: false,
          followUpDelaySeconds: 0.2,
          outgoingMessageDelaySeconds: 0.3
        }
      });
      process.env.COHERE_API_KEY = 'test-key';
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          message: { content: [{ type: 'text', text: 'First answer.\n\nFollow-up answer.' }] }
        })
      });

      try {
        const pending = replyToIncoming(sock, makeMessage({ id: 'timed-send' }), { scope });
        await flushMicrotasks();
        assert.equal(sent.length, 0);
        clock.advance(99);
        await flushMicrotasks();
        assert.equal(sent.length, 0);

        clock.advance(1);
        for (let index = 0; index < 8; index += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          await flushMicrotasks();
          if (sent.length) break;
        }
        assert.equal(sent.length, 1);
        assert.equal(sent[0][1].text, 'First answer.');

        clock.advance(299);
        await flushMicrotasks();
        assert.equal(sent.length, 1);
        clock.advance(1);
        for (let index = 0; index < 8; index += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          await flushMicrotasks();
          if (sent.length === 2) break;
        }
        assert.equal(sent.length, 2);
        assert.equal(sent[1][1].text, 'Follow-up answer.');
        assert.equal(await pending, true);

        const preparedReply = sendPreparedReply(
          sock,
          makeMessage({ id: 'timed-prepared-send' }),
          'Prepared away reply.',
          { scope }
        );
        await flushMicrotasks();
        assert.equal(sent.length, 2);
        clock.advance(99);
        await flushMicrotasks();
        assert.equal(sent.length, 2);
        clock.advance(1);
        await flushMicrotasks();
        assert.equal(await preparedReply, true);
        assert.equal(sent.length, 3);
        assert.equal(sent[2][1].text, 'Prepared away reply.');
      } finally {
        clock.restore();
        global.fetch = originalFetch;
        if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
        else process.env.COHERE_API_KEY = originalApiKey;
      }
    });
    await flushMicrotasks();
    clock.advance([...clock.timers.values()][0].dueAt - clock.now());
    await flushMicrotasks();
    assert.equal(await webReply, true);
    assert.deepEqual(
      requests[3].body.messages.map(({ role }) => role),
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
    assert.equal(requests.length, requestCount);

    const groupReply = replyToIncoming(sock, makeMessage({
      id: 'group-mentioned',
      chat: '123@g.us',
      mentions: ['15559999999@s.whatsapp.net']
    }), { scope: 'main' });
    await flushMicrotasks();
    clock.advance([...clock.timers.values()][0].dueAt - clock.now());
    await flushMicrotasks();
    assert.equal(await groupReply, true);

    const cancelled = replyToIncoming(
      sock,
      makeMessage({ id: 'cancel-me' }),
      { scope: 'cancel-scope' }
    );
    await flushMicrotasks();
    cancelPendingReplies('cancel-scope');
    await flushMicrotasks();
    assert.equal(await cancelled, false);

    const disconnected = replyToIncoming(
      sock,
      makeMessage({ id: 'disconnect-before-send' }),
      { scope: 'disconnect-scope' }
    );
    await flushMicrotasks();
    sock.ws.readyState = 3;
    clock.advance([...clock.timers.values()][0].dueAt - clock.now());
    await flushMicrotasks();
    assert.equal(await disconnected, false);

    sock.ws.readyState = 1;
    await accountAiSettings.set('disabled-scope', { enabled: false });
    const requestCountBeforeDisabledReply = requests.length;
    const disabledReply = replyToIncoming(
      sock,
      makeMessage({ id: 'ai-disabled' }),
      { scope: 'disabled-scope' }
    );
    await flushMicrotasks();
    assert.equal(await disabledReply, false);
    assert.equal(requests.length, requestCountBeforeDisabledReply);
  } finally {
    clock.restore();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
    else process.env.COHERE_API_KEY = originalApiKey;
    await fs.rm(profilePath, { force: true });
    await fs.rm(trainingPath, { force: true });
    await fs.rm(aiSettingsPath, { force: true });
  }
});

test('existing command handling continues to execute prefixed commands', async () => {
  const mocks = [
    ['../lib/auto', { runAutoFeatures: async () => {} }],
    ['../lib/permissions', { assertAllowed: async () => null }],
    ['../lib/cooldown', { checkCooldown: () => null }],
    ['../lib/antispam', { checkSpam: () => ({ blocked: false }) }],
    ['../modules/assistant/activity', { touch: async () => {} }],
    ['../lib/ui', { status: (_level, text) => text }]
  ];

  for (const [modulePath, exports] of mocks) {
    const resolved = require.resolve(modulePath);
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports
    };
  }

  const handlerPath = require.resolve('../lib/handler');
  delete require.cache[handlerPath];
  const { handleMessage } = require('../lib/handler');
  let commandRuns = 0;
  const commandState = {
    aliases: new Map(),
    commands: new Map([['menu', {
      name: 'menu',
      cooldown: 0,
      run: async () => { commandRuns += 1; }
    }]]),
    commandsUsed: 0
  };
  const message = {
    text: '.menu',
    sender: '15550000002@s.whatsapp.net',
    senderNumber: '15550000002',
    chat: '15550000001@s.whatsapp.net',
    isGroup: false,
    fromMe: false,
    reply: async () => {}
  };

  await handleMessage({ sendPresenceUpdate: async () => {} }, message, commandState);
  assert.equal(commandRuns, 1);
  assert.equal(commandState.commandsUsed, 1);
});

test('composer draft generation uses account AI context and never sends', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.COHERE_API_KEY;
  const scope = JSON.stringify(['web', 'draft-owner', 'draft-number']);
  const request = {};
  await accountAiSettings.set(scope, {
    ai: { language: 'Swahili', tone: 'warm', temperature: 0.25, maximumResponseTokens: 180 }
  });
  process.env.COHERE_API_KEY = 'draft-test-key';
  global.fetch = async (url, options) => {
    request.url = url;
    request.body = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ message: { content: [{ type: 'text', text: 'Nimekukosa, lakini najifanya niko sawa 😄' }] } })
    };
  };
  try {
    const draft = await generateDraft({
      scope,
      context: [
        { role: 'user', content: 'I might be free tomorrow.' },
        { role: 'assistant', content: 'Let me know what time works.' }
      ],
      instructions: 'Tell her I missed her but make it playful.',
      transform: 'playful'
    });
    assert.equal(draft, 'Nimekukosa, lakini najifanya niko sawa 😄');
    assert.equal(request.url, 'https://api.cohere.com/v2/chat');
    assert.equal(request.body.temperature, 0.25);
    assert.equal(request.body.max_tokens, 180);
    assert.match(request.body.messages[0].content, /preferred language Swahili/);
    assert.match(request.body.messages.at(-1).content, /Tell her I missed her but make it playful/);
    assert.deepEqual(request.body.messages.slice(1, 3).map((message) => message.role), ['user', 'assistant']);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
    else process.env.COHERE_API_KEY = originalApiKey;
  }
});

test('exact next-reply override sends unchanged text once and is marked sent', async () => {
  const originalApiKey = process.env.COHERE_API_KEY;
  const scope = JSON.stringify(['web', 'override-owner', 'override-number']);
  const exactText = '  I missed you 😊\n\nI will come tomorrow.  ';
  const sent = [];
  const sock = {
    user: { id: '15559999999:1@s.whatsapp.net' },
    ws: { readyState: 1 },
    sendMessage: async (...args) => { sent.push(args); return { key: { id: 'override-sent' } }; }
  };
  await accountAiSettings.set(scope, {
    timing: {
      minimumDelaySeconds: 0,
      maximumDelaySeconds: 0,
      randomDelay: false,
      typingIndicator: false
    }
  });
  const override = await replyOverrides.create(scope, '15550000001@s.whatsapp.net', {
    type: 'exact',
    content: exactText,
    expiresInMinutes: 5
  });
  delete process.env.COHERE_API_KEY;
  try {
    const result = await replyToIncoming(sock, makeMessage({ id: 'next-exact' }), { scope });
    assert.equal(result, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1].text, exactText);
    assert.equal(await replyToIncoming(sock, makeMessage({ id: 'next-exact' }), { scope }), false);
    const [saved] = await replyOverrides.list(scope, '15550000001@s.whatsapp.net');
    assert.equal(saved.id, override.id);
    assert.equal(saved.status, 'sent');
  } finally {
    if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
    else process.env.COHERE_API_KEY = originalApiKey;
    await fs.rm(overridesPath, { force: true });
  }
});

test('instruction override requiring approval creates a draft without sending', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.COHERE_API_KEY;
  const scope = JSON.stringify(['web', 'approval-owner', 'approval-number']);
  const sent = [];
  const sock = {
    user: { id: '15559999999:1@s.whatsapp.net' },
    ws: { readyState: 1 },
    sendMessage: async (...args) => { sent.push(args); }
  };
  await accountAiSettings.set(scope, {
    timing: {
      minimumDelaySeconds: 0,
      maximumDelaySeconds: 0,
      randomDelay: false,
      typingIndicator: false
    }
  });
  const override = await replyOverrides.create(scope, '15550000001@s.whatsapp.net', {
    type: 'instruction',
    content: 'Reply warmly and ask what time she will be free.',
    approvalRequired: true,
    expiresInMinutes: 10
  });
  process.env.COHERE_API_KEY = 'approval-test-key';
  global.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    assert.match(request.messages.at(-1).content, /what time she will be free/);
    return {
      ok: true,
      status: 200,
      json: async () => ({ message: { content: [{ type: 'text', text: 'I would love to see you. What time are you free?' }] } })
    };
  };
  try {
    const result = await replyToIncoming(sock, makeMessage({ id: 'next-instruction' }), { scope });
    assert.equal(result, true);
    assert.equal(sent.length, 0);
    const [saved] = await replyOverrides.list(scope, '15550000001@s.whatsapp.net');
    assert.equal(saved.id, override.id);
    assert.equal(saved.status, 'pending');
    assert.equal(saved.awaitingApproval, true);
    assert.equal(saved.approvalDraft, 'I would love to see you. What time are you free?');
    const approval = await replyOverrides.beginApprovalSend(scope, override.id);
    assert.equal(approval.override.approvalDraft, saved.approvalDraft);
    await replyOverrides.completeApprovalSend(scope, override.id, approval.token, false);
    assert.equal((await replyOverrides.list(scope, '15550000001@s.whatsapp.net'))[0].status, 'pending');
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.COHERE_API_KEY;
    else process.env.COHERE_API_KEY = originalApiKey;
    await fs.rm(overridesPath, { force: true });
  }
});
