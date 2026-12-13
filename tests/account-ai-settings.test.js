'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const settingsFile = path.join(os.tmpdir(), `jackioko-settings-${process.pid}.json`);
process.env.JACKIOKO_AI_SETTINGS_FILE = settingsFile;

const settings = require('../modules/account-ai-settings');

test('settings updates persist, merge partially, and affect reads immediately per account', async () => {
  const firstScope = JSON.stringify(['web', 'owner-1', 'number/a']);
  const secondScope = JSON.stringify(['web', 'owner-1', 'number_a']);

  await settings.set(firstScope, {
    timing: {
      minimumDelaySeconds: 1.25,
      maximumDelaySeconds: 8,
      randomDelay: false
    },
    ai: { temperature: 0.35 }
  });
  assert.equal(settings.chooseReplyDelayMs(settings.get(firstScope)), 1250);
  assert.equal(settings.get(firstScope).ai.temperature, 0.35);
  assert.equal(settings.get(firstScope).timing.typingIndicator, true);
  assert.equal(settings.get(secondScope).timing.minimumDelaySeconds, 45);

  await settings.set(firstScope, { ai: { language: 'Swahili' } });
  assert.equal(settings.get(firstScope).ai.language, 'Swahili');
  assert.equal(settings.get(firstScope).ai.temperature, 0.35);
  assert.equal(settings.get(firstScope).timing.minimumDelaySeconds, 1.25);
});

test('random delay selects within validated seconds range and fixed mode ignores maximum', async () => {
  const scope = 'timing-test';
  const value = await settings.set(scope, {
    timing: { minimumDelaySeconds: 0.75, maximumDelaySeconds: 3.25, randomDelay: true }
  });
  assert.equal(settings.chooseReplyDelayMs(value, () => 0), 750);
  assert.equal(settings.chooseReplyDelayMs(value, () => 0.5), 2000);
  assert.equal(settings.chooseReplyDelayMs(value, () => 1), 3250);
  const fixed = await settings.set(scope, { timing: { randomDelay: false } });
  assert.equal(settings.chooseReplyDelayMs(fixed), 750);
});

test('settings reject invalid delay ranges, unsupported fields, and invalid timezones', async () => {
  await assert.rejects(
    settings.set('invalid-range', { timing: { minimumDelaySeconds: 8, maximumDelaySeconds: 2 } }),
    /Minimum reply delay cannot exceed maximum/
  );
  await assert.rejects(
    settings.set('invalid-type', { ai: { temperature: 1.5 } }),
    /temperature must be a number/
  );
  await assert.rejects(
    settings.set('invalid-field', { timing: { hiddenToggle: true } }),
    /Unknown timing setting/
  );
  await assert.rejects(
    settings.set('invalid-timezone', { timing: { quietHours: { timezone: 'Mars/Olympus' } } }),
    /valid IANA timezone/
  );
});

test('quiet hours support daytime and overnight ranges in the selected timezone', async () => {
  const scope = 'quiet-hours-test';
  await settings.set(scope, {
    timing: {
      quietHours: {
        enabled: true,
        start: '22:00',
        end: '06:00',
        timezone: 'UTC'
      }
    }
  });
  assert.equal(settings.isQuietHours(settings.get(scope), new Date('2026-01-01T23:00:00Z')), true);
  assert.equal(settings.isQuietHours(settings.get(scope), new Date('2026-01-01T05:59:00Z')), true);
  assert.equal(settings.isQuietHours(settings.get(scope), new Date('2026-01-01T12:00:00Z')), false);

  await settings.set(scope, { timing: { quietHours: { start: '09:00', end: '17:00' } } });
  assert.equal(settings.isQuietHours(settings.get(scope), new Date('2026-01-01T12:00:00Z')), true);
  assert.equal(settings.isQuietHours(settings.get(scope), new Date('2026-01-01T17:00:00Z')), false);
});

test('corrupt settings return defaults and are not overwritten on update', async () => {
  await fs.writeFile(settingsFile, '{not json', 'utf8');
  const value = settings.get('corrupt-store');
  assert.equal(value.enabled, true);
  await assert.rejects(settings.set('corrupt-store', { enabled: false }), /refusing to overwrite/);
  assert.equal(await fs.readFile(settingsFile, 'utf8'), '{not json');
  await fs.rm(settingsFile, { force: true });
});
