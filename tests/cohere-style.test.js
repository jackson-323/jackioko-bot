const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const profilePath = path.join(
  os.tmpdir(),
  `cohere-style-test-${process.pid}-${Date.now()}.json`
);
const generatedIdsPath = `${profilePath}.generated-ids.json`;
process.env.COHERE_STYLE_PROFILE_FILE = profilePath;
process.env.COHERE_GENERATED_IDS_FILE = generatedIdsPath;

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

const style = require('../lib/cohere-style');

function makeMessage({ id, chat, text, fromMe = true, forwarded = false }) {
  return {
    id,
    chat,
    type: 'conversation',
    text,
    fromMe,
    raw: {
      key: { id, remoteJid: chat, fromMe },
      message: forwarded
        ? { extendedTextMessage: { contextInfo: { isForwarded: true } } }
        : { conversation: text }
    }
  };
}

async function waitForFile(filePath) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await fs.access(filePath);
      return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('generated-message ID file was not persisted');
}

test('style profiles learn only owner-written text and remain scoped by account and number', async () => {
  const mainScope = 'main';
  const webOne = JSON.stringify(['web', 'user-1', 'number-1']);
  const webTwo = JSON.stringify(['web', 'user-1', 'number-2']);
  const webThree = JSON.stringify(['web', 'user-2', 'number-1']);
  const chat = '15550000001@s.whatsapp.net';

  try {
    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'main-owner-1',
      chat,
      text: 'hey, sounds good!'
    }), mainScope), true);
    assert.match(await style.getStylePrompt(mainScope), /based on 1 manually sent messages/);
    assert.match(await style.getStylePrompt(mainScope), /lowercase/);

    const sock = {
      sendMessage: async () => ({ key: { id: 'generated-1' } })
    };
    style.installSocket(sock, mainScope);
    await sock.sendMessage(chat, { text: 'Bot-generated reply' });
    await waitForFile(generatedIdsPath);
    const generatedIds = JSON.parse(await fs.readFile(generatedIdsPath, 'utf8'));
    assert.ok(generatedIds[mainScope].includes('generated-1'));

    const styleModulePath = require.resolve('../lib/cohere-style');
    delete require.cache[styleModulePath];
    const restartedStyle = require('../lib/cohere-style');
    const originalNow = Date.now;
    try {
      Date.now = () => originalNow() + 3 * 60 * 1000;
      assert.equal(await restartedStyle.observeMessage(null, makeMessage({
        id: 'generated-1',
        chat,
        text: 'Bot-generated reply'
      }), mainScope), false);
      assert.match(await restartedStyle.getStylePrompt(mainScope), /based on 1 manually sent messages/);
    } finally {
      Date.now = originalNow;
    }
    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'generated-1',
      chat,
      text: 'Bot-generated reply'
    }), mainScope), false);
    assert.match(await style.getStylePrompt(mainScope), /based on 1 manually sent messages/);
    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'someone-else',
      chat,
      text: 'not an owner message',
      fromMe: false
    }), mainScope), false);

    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'owner-command',
      chat,
      text: '.menu'
    }), mainScope), false);
    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'owner-forward',
      chat,
      text: 'forwarded words',
      forwarded: true
    }), mainScope), false);

    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'web-owner-1',
      chat,
      text: 'Good morning, thank you!'
    }), webOne), true);
    assert.match(await style.getStylePrompt(webOne), /based on 1 manually sent messages/);
    assert.equal(await style.getStylePrompt(webTwo), '');
    assert.equal(await style.getStylePrompt(webThree), '');

    assert.equal(await style.observeMessage(null, makeMessage({
      id: 'web-owner-2',
      chat,
      text: 'yeah, no worries'
    }), webOne), true);
    assert.match(await style.getStylePrompt(webOne), /based on 2 manually sent messages/);
    assert.match(await style.getStylePrompt(mainScope), /based on 1 manually sent messages/);
  } finally {
    await fs.rm(profilePath, { force: true });
    await fs.rm(generatedIdsPath, { force: true });
    delete process.env.COHERE_STYLE_PROFILE_FILE;
    delete process.env.COHERE_GENERATED_IDS_FILE;
  }
});
