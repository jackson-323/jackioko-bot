'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { archiveMessage } = require('../../lib/turso-repository');
const { getAccountId } = require('../../lib/turso-repository');
const { isTemporaryDatabaseError } = require('../../lib/turso');

const MAX_ATTEMPTS = 8;
const MAX_BATCH_SIZE = 20;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 300000;
const CONFIGURATION_RECHECK_MS = 300000;
const WRITE_TIMEOUT_MS = 10000;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const outboxes = new Map();

function isMissing(error) {
  return error && error.code === 'ENOENT';
}

async function writeNewJson(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, JSON.stringify(value), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    });
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    try {
      await fs.unlink(temporaryPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return true;
}

class TursoArchiveOutbox {
  constructor({
    directory,
    identity,
    writer = archiveMessage,
    onError = () => {},
    autoStart = true,
    writeTimeoutMs = WRITE_TIMEOUT_MS,
    retryBaseMs = RETRY_BASE_MS
  }) {
    if (!directory) throw new TypeError('An outbox directory is required.');
    this.directory = path.resolve(directory);
    this.identity = Object.freeze({
      ownerId: String(identity?.ownerId || '').trim(),
      kind: String(identity?.kind || ''),
      numberId: String(identity?.numberId || '').trim()
    });
    this.accountId = getAccountId(this.identity);
    this.writer = writer;
    this.onError = onError;
    this.autoStart = autoStart;
    this.writeTimeoutMs = writeTimeoutMs;
    this.retryBaseMs = retryBaseMs;
    this.pending = new Map();
    this.loaded = false;
    this.initializing = null;
    this.flushPromise = null;
    this.activeWrite = null;
    this.timer = null;
    this.configurationBlockedUntil = 0;
    this.lastConfigurationLogAt = 0;
    this.stopped = false;
  }

  async init({ createDirectory = true } = {}) {
    if (this.loaded) return;
    if (this.initializing) return this.initializing;

    this.initializing = (async () => {
      if (createDirectory) {
        await fs.mkdir(this.directory, { recursive: true });
      }

      let filenames;
      try {
        filenames = await fs.readdir(this.directory);
      } catch (error) {
        if (isMissing(error) && !createDirectory) {
          return;
        }
        throw error;
      }

      const candidates = new Map();
      for (const filename of filenames) {
        const match = /^([a-f0-9]{64})\.(\d+)\.json$/.exec(filename);
        if (!match) continue;

        const filePath = path.join(this.directory, filename);
        try {
          const entry = JSON.parse(await fs.readFile(filePath, 'utf8'));
          if (!this.isValidEntry(entry, match[1])) {
            this.report('INVALID_OUTBOX_ENTRY');
            continue;
          }
          const previous = candidates.get(entry.key);
          if (!previous || entry.attempts > previous.entry.attempts) {
            candidates.set(entry.key, { entry, filePath });
          }
        } catch (error) {
          this.report(error.code || 'UNREADABLE_OUTBOX_ENTRY');
        }
      }

      for (const [key, pending] of candidates) {
        this.pending.set(key, pending);
      }
      this.loaded = true;
      this.stopped = false;
      this.schedule(0);
    })();

    try {
      await this.initializing;
    } finally {
      this.initializing = null;
    }
  }

  isValidEntry(entry, filenameKey) {
    return Boolean(
      entry &&
      entry.key === filenameKey &&
      entry.accountId === this.accountId &&
      entry.record?.accountId === this.accountId &&
      entry.identity?.ownerId === this.identity.ownerId &&
      entry.identity?.kind === this.identity.kind &&
      entry.identity?.numberId === this.identity.numberId &&
      this.getKey(entry.record) === filenameKey &&
      Number.isInteger(entry.attempts) &&
      entry.attempts >= 0 &&
      Number.isFinite(entry.nextAttemptAt)
    );
  }

  getKey(record) {
    if (
      !record ||
      typeof record.conversationJid !== 'string' ||
      !record.conversationJid ||
      typeof record.messageId !== 'string' ||
      !record.messageId
    ) {
      const error = new Error('A conversation JID and stable message ID are required.');
      error.code = 'INVALID_ARCHIVE_IDENTITY';
      throw error;
    }

    return crypto.createHash('sha256')
      .update(`${this.accountId}\0${record.conversationJid}\0${record.messageId}`)
      .digest('hex');
  }

  async enqueue(record) {
    if (!this.loaded) await this.init();
    if (record?.accountId !== this.accountId) {
      const error = new Error('Archive record account does not match this outbox.');
      error.code = 'ACCOUNT_IDENTITY_MISMATCH';
      throw error;
    }

    const key = this.getKey(record);
    if (this.pending.has(key) || await this.deadLetterExists(key)) return false;

    const entry = {
      key,
      accountId: this.accountId,
      identity: this.identity,
      record,
      attempts: 0,
      nextAttemptAt: Date.now()
    };
    const filePath = this.pendingPath(key, 0);
    const created = await writeNewJson(filePath, entry);
    if (created) {
      this.pending.set(key, { entry, filePath });
      this.schedule(0);
    }
    return created;
  }

  pendingPath(key, attempt) {
    return path.join(this.directory, `${key}.${attempt}.json`);
  }

  deadLetterPath(key) {
    return path.join(this.directory, `${key}.dead.json`);
  }

  async deadLetterExists(key) {
    try {
      await fs.access(this.deadLetterPath(key));
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  report(code) {
    try {
      this.onError(String(code || 'ARCHIVE_OUTBOX_ERROR'));
    } catch (error) {
      console.error(
        '[TURSO_ARCHIVE_OUTBOX] Error logger failed.',
        error.code || error.name || 'LOGGER_FAILURE'
      );
    }
  }

  schedule(delayMs) {
    if (
      !this.autoStart ||
      this.stopped ||
      !this.loaded ||
      this.pending.size === 0 ||
      this.activeWrite
    ) return;
    if (this.timer) clearTimeout(this.timer);

    const now = Date.now();
    const configurationDelay = Math.max(0, this.configurationBlockedUntil - now);
    const nextDue = Math.min(...[...this.pending.values()].map(({ entry }) => entry.nextAttemptAt));
    const delay = Math.max(delayMs, configurationDelay, nextDue - now, 0);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    this.timer.unref?.();
  }

  async flush() {
    if (!this.loaded) await this.init();
    if (this.flushPromise) return this.flushPromise;
    if (this.activeWrite || Date.now() < this.configurationBlockedUntil) return;

    this.flushPromise = this.flushDueEntries();
    try {
      await this.flushPromise;
    } catch (error) {
      this.configurationBlockedUntil = Date.now() + CONFIGURATION_RECHECK_MS;
      this.report(error.code || 'OUTBOX_PROCESSING_FAILED');
    } finally {
      this.flushPromise = null;
      this.schedule(0);
    }
  }

  async flushDueEntries() {
    const entries = [...this.pending.values()]
      .sort((left, right) => left.entry.nextAttemptAt - right.entry.nextAttemptAt)
      .slice(0, MAX_BATCH_SIZE);

    for (const pending of entries) {
      if (pending.entry.nextAttemptAt > Date.now()) continue;
      try {
        await this.writeWithTimeout(pending);
        await this.removePendingKey(pending.entry.key);
      } catch (error) {
        if (error.code === 'TURSO_CONFIGURATION_ERROR') {
          this.configurationBlockedUntil = Date.now() + CONFIGURATION_RECHECK_MS;
          if (Date.now() >= this.lastConfigurationLogAt) {
            this.report(error.code);
            this.lastConfigurationLogAt = this.configurationBlockedUntil;
          }
          break;
        }

        await this.recordFailure(pending, error);
        if (this.activeWrite) break;
      }
    }
  }

  async writeWithTimeout(pending) {
    const operation = Promise.resolve().then(() => (
      this.writer(this.identity, pending.entry.record)
    ));
    this.activeWrite = { key: pending.entry.key, operation };
    let timeoutHandle;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timeoutHandle = setTimeout(() => resolve({ timedOut: true }), this.writeTimeoutMs);
      timeoutHandle.unref?.();
    });

    operation.then(
      () => {
        if (timedOut) void this.removePendingKey(pending.entry.key);
      },
      () => {}
    ).finally(() => {
      if (this.activeWrite?.operation === operation) {
        this.activeWrite = null;
        this.schedule(0);
      }
    }).catch(() => {});

    const outcome = await Promise.race([
      operation.then((result) => ({ result }), (error) => ({ error })),
      timeout
    ]);
    clearTimeout(timeoutHandle);

    if (outcome.timedOut) {
      timedOut = true;
      if (this.activeWrite?.operation === operation) {
        this.activeWrite = null;
      }
      const error = new Error('Turso archive write timed out.');
      error.code = 'TURSO_WRITE_TIMEOUT';
      error.retryable = true;
      throw error;
    }
    if (outcome.error) throw outcome.error;
    return outcome.result;
  }

  async recordFailure(pending, error) {
    const retryable = error.retryable === true || isTemporaryDatabaseError(error);
    const attempts = pending.entry.attempts + 1;
    const errorCode = String(error.code || error.name || 'ARCHIVE_WRITE_FAILED');
    const nextEntry = {
      ...pending.entry,
      attempts,
      lastErrorCode: errorCode,
      nextAttemptAt: Date.now() + Math.min(
        this.retryBaseMs * (2 ** Math.max(0, attempts - 1)),
        RETRY_MAX_MS
      )
    };

    this.report(errorCode);
    if (!retryable || attempts >= MAX_ATTEMPTS) {
      const deadEntry = {
        ...nextEntry,
        deadLetteredAt: Date.now()
      };
      await writeNewJson(this.deadLetterPath(pending.entry.key), deadEntry);
      await this.removeFile(pending.filePath);
      this.pending.delete(pending.entry.key);
      return;
    }

    const nextPath = this.pendingPath(pending.entry.key, attempts);
    await writeNewJson(nextPath, nextEntry);
    this.pending.set(pending.entry.key, { entry: nextEntry, filePath: nextPath });
    await this.removeFile(pending.filePath);
  }

  async removePendingKey(key) {
    const names = await fs.readdir(this.directory);
    const prefix = `${key}.`;
    for (const name of names) {
      if (name.startsWith(prefix) && (name.endsWith('.json') || name.endsWith('.dead.json'))) {
        await this.removeFile(path.join(this.directory, name));
      }
    }
    this.pending.delete(key);
  }

  async removeFile(filePath) {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async shutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

function createTursoArchiveOutbox(options) {
  const directory = path.resolve(options.directory);
  const existing = outboxes.get(directory);
  if (existing) {
    const accountId = getAccountId(options.identity);
    if (existing.accountId !== accountId) {
      const error = new Error('Outbox directory is already assigned to another account.');
      error.code = 'OUTBOX_ACCOUNT_MISMATCH';
      throw error;
    }
    return existing;
  }
  const outbox = new TursoArchiveOutbox(options);
  outboxes.set(directory, outbox);
  return outbox;
}

async function recoverPendingArchiveOutboxes(memoryRoot, options = {}) {
  const accountsRoot = path.join(memoryRoot, 'accounts');
  let owners;
  try {
    owners = await fs.readdir(accountsRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }

  for (const owner of owners) {
    if (!owner.isDirectory() || !SAFE_SEGMENT.test(owner.name)) continue;
    const ownerRoot = path.join(accountsRoot, owner.name);
    let numbers;
    try {
      numbers = await fs.readdir(ownerRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }

    for (const number of numbers) {
      if (!number.isDirectory() || !SAFE_SEGMENT.test(number.name)) continue;
      const identity = {
        ownerId: owner.name,
        kind: 'website',
        numberId: number.name
      };
      const directory = path.join(ownerRoot, number.name, 'memory', 'turso-outbox');
      const outbox = createTursoArchiveOutbox({ ...options, directory, identity });
      await outbox.init({ createDirectory: false });
    }
  }
}

async function shutdownAllTursoArchiveOutboxes() {
  await Promise.all([...outboxes.values()].map((outbox) => outbox.shutdown()));
}

module.exports = {
  TursoArchiveOutbox,
  createTursoArchiveOutbox,
  recoverPendingArchiveOutboxes,
  shutdownAllTursoArchiveOutboxes
};
