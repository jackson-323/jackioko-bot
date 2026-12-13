'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const file = path.join(os.tmpdir(), `jackioko-overrides-${process.pid}.json`);
process.env.JACKIOKO_REPLY_OVERRIDES_FILE = file;
const overrides = require('../modules/manual-reply-overrides');

const chat = '15550000001@s.whatsapp.net';

test('exact overrides preserve their exact text and are consumed once', async () => {
  const scope = JSON.stringify(['web', 'owner-exact', 'number-1']);
  const exactText = '  Hello there!\n\nI will be there at 5.  ';
  const created = await overrides.create(scope, chat, {
    type: 'exact',
    content: exactText,
    expiresInMinutes: 10
  });
  const [first, concurrent] = await Promise.all([
    overrides.claimNext(scope, chat, 'incoming-1'),
    overrides.claimNext(scope, chat, 'incoming-2')
  ]);
  const claim = [first, concurrent].find((item) => item?.kind === 'claimed-by-us');
  assert.ok(claim);
  assert.equal([first, concurrent].filter((item) => item?.kind === 'claimed-by-us').length, 1);
  assert.equal(claim.override.content, exactText);
  assert.equal(await overrides.beginClaimSend(scope, created.id, claim.token), true);
  assert.equal(await overrides.completeClaim(scope, created.id, claim.token, true), true);
  const [saved] = await overrides.list(scope, chat);
  assert.equal(saved.status, 'sent');
  assert.equal(saved.content, exactText);
  assert.equal(saved.claimToken, undefined);
});

test('instruction overrides can require approval and retry after a failed send', async () => {
  const scope = 'approval-scope';
  const created = await overrides.create(scope, chat, {
    type: 'instruction',
    content: 'Reply warmly and ask what time works.',
    approvalRequired: true,
    expiresInMinutes: 30
  });
  const claim = await overrides.claimNext(scope, chat, 'incoming-approval');
  assert.equal(claim.kind, 'claimed-by-us');
  assert.equal(await overrides.saveApprovalDraft(
    scope,
    created.id,
    claim.token,
    'That sounds lovely. What time works for you?',
    'incoming-approval'
  ), true);
  let [pending] = await overrides.list(scope, chat);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.awaitingApproval, true);
  assert.equal(pending.approvalDraft, 'That sounds lovely. What time works for you?');

  const sending = await overrides.beginApprovalSend(scope, created.id);
  await assert.rejects(overrides.beginApprovalSend(scope, created.id), { statusCode: 409 });
  assert.equal(await overrides.completeApprovalSend(scope, created.id, sending.token, false), true);
  const retry = await overrides.beginApprovalSend(scope, created.id);
  assert.equal(await overrides.completeApprovalSend(scope, created.id, retry.token, true), true);
  [pending] = await overrides.list(scope, chat);
  assert.equal(pending.status, 'sent');
});

test('overrides are isolated by account and conversation and can be edited or cancelled', async () => {
  const firstScope = JSON.stringify(['web', 'owner-a', 'number-a']);
  const otherScope = JSON.stringify(['web', 'owner-b', 'number-a']);
  const otherChat = '15550000002@s.whatsapp.net';
  const first = await overrides.create(firstScope, chat, {
    type: 'exact',
    content: 'First message'
  });
  await overrides.create(firstScope, otherChat, {
    type: 'exact',
    content: 'Other conversation'
  });
  await overrides.create(otherScope, chat, {
    type: 'exact',
    content: 'Other account'
  });

  await overrides.edit(firstScope, first.id, {
    type: 'instruction',
    content: 'Ask a friendly follow-up.',
    approvalRequired: true,
    expiresInMinutes: 20
  });
  const [edited] = await overrides.list(firstScope, chat);
  assert.equal(edited.type, 'instruction');
  assert.equal(edited.content, 'Ask a friendly follow-up.');
  assert.equal(edited.approvalRequired, true);

  await overrides.cancel(firstScope, first.id);
  const [cancelled] = await overrides.list(firstScope, chat);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await overrides.list(firstScope, otherChat))[0].content, 'Other conversation');
  assert.equal((await overrides.list(otherScope, chat))[0].content, 'Other account');
});

test('unused overrides expire and pause state stays account-conversation scoped', async () => {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  try {
    const scope = 'expiry-scope';
    const created = await overrides.create(scope, chat, {
      type: 'instruction',
      content: 'Use a warm tone.',
      expiresInMinutes: 1
    });
    now += 60_001;
    const [expired] = await overrides.list(scope, chat);
    assert.equal(expired.id, created.id);
    assert.equal(expired.status, 'expired');

    const interrupted = await overrides.create(scope, chat, {
      type: 'exact',
      content: 'Do not send twice.',
      expiresInMinutes: 30
    });
    const claim = await overrides.claimNext(scope, chat, 'interrupted-incoming');
    await overrides.beginClaimSend(scope, interrupted.id, claim.token);
    now += 10 * 60 * 1000 + 1;
    const [recovered] = await overrides.list(scope, chat);
    assert.equal(recovered.id, interrupted.id);
    assert.equal(recovered.status, 'expired');

    await overrides.setPaused(scope, chat, true);
    assert.equal(await overrides.isPaused(scope, chat), true);
    assert.equal(await overrides.isPaused(scope, '15550000002@s.whatsapp.net'), false);
    assert.equal(await overrides.isPaused('other-scope', chat), false);
    await overrides.setPaused(scope, chat, false);
    assert.equal(await overrides.isPaused(scope, chat), false);
  } finally {
    Date.now = originalNow;
    await fs.rm(file, { force: true });
  }
});
