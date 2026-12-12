'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('fs-extra');
const os = require('node:os');

test('serializeMessage exposes saved contact and group names', () => {
  const { serializeMessage } = require('../lib/serialize');
  const sock = {
    user: { id: '254700000000@s.whatsapp.net' },
    store: {
      contacts: {
        '254711111111@s.whatsapp.net': { name: 'Alice' },
        '120363000@g.us': { name: 'Stale Group Name' }
      },
      groups: {
        '120363000@g.us': { subject: 'JACKIOKO Community' }
      }
    }
  };
  const raw = {
    key: {
      id: 'CONTACT_TEST',
      remoteJid: '120363000@g.us',
      participant: '254711111111@s.whatsapp.net',
      fromMe: false
    },
    message: { conversation: 'Hello' }
  };
  const message = serializeMessage(sock, raw);
  assert.equal(message.senderName, 'Alice');
  assert.equal(message.groupName, 'JACKIOKO Community');
});

test('training examples stay isolated by account scope', async () => {
  const previousCwd = process.cwd();
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'training-'));
  process.chdir(temp);
  try {
    const training = require('../modules/training');
    const first = await training.upsert('account-a', {
      original: 'How do I reset my password?',
      preferred: 'Use the account settings reset link.',
      status: 'approved'
    });
    await training.upsert('account-b', {
      original: 'What is the price?',
      preferred: 'Please contact sales.',
      status: 'approved'
    });
    assert.deepEqual((await training.approvedExamples('account-a')).map((item) => item.id), [first.id]);
    assert.equal((await training.approvedExamples('account-b')).length, 1);
  } finally {
    process.chdir(previousCwd);
  }
});
