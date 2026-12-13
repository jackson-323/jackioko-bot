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
    const imported = await training.importConversation('account-a', [
      '13/12/26, 10:00 - Alice: Hi, do you deliver to Nairobi?',
      '13/12/26, 10:01 - Jack: Yes, we deliver there every day.',
      '13/12/26, 10:02 - Alice: How much is delivery?',
      '13/12/26, 10:03 - Jack: Delivery costs 300 shillings.'
    ].join('\n'), { assistantName: 'Jack' });
    assert.equal(imported.imported, 2);
    assert.equal(imported.examples.every((example) => example.status === 'approved'), true);
    const repeatedImport = await training.importConversation('account-a', [
      '13/12/26, 10:00 - Alice: Hi, do you deliver to Nairobi?',
      '13/12/26, 10:01 - Jack: Yes, we deliver there every day.',
      '13/12/26, 10:02 - Alice: How much is delivery?',
      '13/12/26, 10:03 - Jack: Delivery costs 300 shillings.'
    ].join('\n'), { assistantName: 'Jack' });
    assert.equal(repeatedImport.imported, 0);
    assert.equal(repeatedImport.duplicatesSkipped, 2);
    await training.upsert('account-b', {
      original: 'What is the price?',
      preferred: 'Please contact sales.',
      status: 'approved'
    });
    await training.upsert('number/a', {
      original: 'Where is my order?',
      preferred: 'Your order is on its way.',
      status: 'approved'
    });
    await training.upsert('number_a', {
      original: 'Can I cancel the order?',
      preferred: 'The order can be cancelled in account settings.',
      status: 'approved'
    });
    await Promise.all([
      training.upsert('concurrent', { original: 'Question one?', preferred: 'Answer one.' }),
      training.upsert('concurrent', { original: 'Question two?', preferred: 'Answer two.' })
    ]);
    const relevant = training.retrieveApprovedExamples('account-a', 'How much is delivery?', 2);
    assert.equal(relevant[0].original, 'How much is delivery?');
    assert.deepEqual(training.retrieveApprovedExamples('account-a', 'What is the weather tomorrow?'), []);
    assert.equal((await training.approvedExamples('account-a')).length, 3);
    assert.equal((await training.approvedExamples('account-b')).length, 1);
    assert.equal((await training.list('number/a')).length, 1);
    assert.equal((await training.list('number_a')).length, 1);
    assert.equal((await training.list('concurrent')).length, 2);
    assert.equal((await training.list('account-a')).some((item) => item.id === first.id), true);

    const accountSettings = require('../modules/account-ai-settings');
    await accountSettings.set('number/a', { enabled: false });
    assert.equal(accountSettings.get('number/a').enabled, false);
    assert.equal(accountSettings.get('number_a').enabled, true);
  } finally {
    process.chdir(previousCwd);
    await fs.remove(temp);
  }
});
