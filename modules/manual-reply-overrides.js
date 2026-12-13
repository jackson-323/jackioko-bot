'use strict';

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');

const FILE = process.env.JACKIOKO_REPLY_OVERRIDES_FILE ||
  path.join(process.cwd(), 'database', 'manual-reply-overrides.json');
let store;
let mutationQueue = Promise.resolve();

function emptyStore() {
  return { overrides: [], pausedConversations: [] };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorWithStatus(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function scopeKey(scope, chat) {
  return JSON.stringify([String(scope), String(chat)]);
}

function publicOverride(record) {
  const { claimToken, sendingToken, ...safe } = record;
  safe.deliveryInProgress = Boolean(sendingToken);
  return clone(safe);
}

async function loadStore() {
  if (store) return store;
  try {
    const saved = await fs.readJson(FILE);
    if (!saved || typeof saved !== 'object' ||
        !Array.isArray(saved.overrides) ||
        !Array.isArray(saved.pausedConversations)) {
      throw new Error('Stored reply overrides have an invalid shape.');
    }
    store = saved;
  } catch (error) {
    if (error.code === 'ENOENT') {
      store = emptyStore();
    } else {
      throw errorWithStatus('Reply override data is unreadable.', 503);
    }
  }
  return store;
}

async function persist(next) {
  await fs.ensureDir(path.dirname(FILE));
  const temporary = `${FILE}.${process.pid}.tmp`;
  await fs.writeJson(temporary, next, { spaces: 2 });
  await fs.move(temporary, FILE, { overwrite: true });
  store = next;
}

function expireDue(data, now = Date.now()) {
  let changed = false;
  for (const record of data.overrides) {
    if (record.status === 'pending' && record.sendingToken &&
        Number(record.sendingAt || record.updatedAt || now) <= now - 10 * 60 * 1000) {
      record.status = 'expired';
      record.expiredAt = now;
      delete record.claimToken;
      delete record.claimMessageId;
      delete record.claimedAt;
      delete record.sendingToken;
      delete record.sendingAt;
      changed = true;
      continue;
    }
    if (record.status === 'pending' && record.expiresAt <= now &&
        !record.sendingToken) {
      record.status = 'expired';
      record.expiredAt = now;
      delete record.claimToken;
      delete record.claimMessageId;
      delete record.claimedAt;
      changed = true;
    }
  }
  return changed;
}

function mutate(operation) {
  const pending = mutationQueue.then(async () => {
    const current = await loadStore();
    const next = clone(current);
    const expired = expireDue(next);
    const result = await operation(next);
    if (expired || result?.changed) await persist(next);
    return result?.value;
  });
  mutationQueue = pending.catch(() => {});
  return pending;
}

async function create(scope, chat, {
  type,
  content,
  expiresInMinutes = 1440,
  approvalRequired = false
}) {
  if (!['exact', 'instruction'].includes(type)) {
    throw errorWithStatus('Override type must be exact or instruction.', 400);
  }
  if (typeof content !== 'string' || !content.trim() ||
      content.length > (type === 'exact' ? 4000 : 2000)) {
    throw errorWithStatus('Override content is empty or too long.', 400);
  }
  if (!Number.isInteger(expiresInMinutes) || expiresInMinutes < 1 || expiresInMinutes > 43200) {
    throw errorWithStatus('Expiry must be an integer from 1 to 43200 minutes.', 400);
  }
  if (typeof approvalRequired !== 'boolean' || (type === 'exact' && approvalRequired)) {
    throw errorWithStatus('Approval is available only for instruction overrides.', 400);
  }

  return mutate((data) => {
    const existing = data.overrides.find((record) =>
      record.scope === String(scope) &&
      record.chat === String(chat) &&
      record.status === 'pending'
    );
    if (existing) {
      throw errorWithStatus('A pending override already exists for this conversation.', 409);
    }
    const now = Date.now();
    const record = {
      id: crypto.randomUUID(),
      scope: String(scope),
      chat: String(chat),
      type,
      content,
      approvalRequired,
      approvalDraft: null,
      awaitingApproval: false,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + expiresInMinutes * 60 * 1000
    };
    data.overrides.push(record);
    return { changed: true, value: publicOverride(record) };
  });
}

async function list(scope, chat = null) {
  return mutate((data) => ({
    changed: false,
    value: data.overrides
      .filter((record) => record.scope === String(scope) &&
        (chat === null || record.chat === String(chat)))
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(publicOverride)
  }));
}

async function claimNext(scope, chat, messageId) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) &&
      item.chat === String(chat) &&
      item.status === 'pending'
    );
    if (!record) return { changed: false, value: null };
    if (record.awaitingApproval || record.sendingToken) {
      return { changed: false, value: { kind: 'waiting', override: publicOverride(record) } };
    }
    if (record.claimToken) {
      return { changed: false, value: { kind: 'claimed', override: publicOverride(record) } };
    }

    record.claimToken = crypto.randomUUID();
    record.claimMessageId = String(messageId || '');
    record.claimedAt = Date.now();
    record.updatedAt = Date.now();
    return {
      changed: true,
      value: { kind: 'claimed-by-us', token: record.claimToken, override: publicOverride(record) }
    };
  });
}

async function beginClaimSend(scope, id, token) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.status !== 'pending' || record.claimToken !== token ||
        record.awaitingApproval || record.sendingToken ||
        data.pausedConversations.some((item) => item.key === scopeKey(scope, record.chat))) {
      return { changed: false, value: false };
    }
    record.sendingToken = token;
    record.sendingAt = Date.now();
    record.updatedAt = Date.now();
    return { changed: true, value: true };
  });
}

async function completeClaim(scope, id, token, sent) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.sendingToken !== token) return { changed: false, value: false };
    delete record.sendingToken;
    delete record.sendingAt;
    delete record.claimToken;
    delete record.claimMessageId;
    delete record.claimedAt;
    if (sent) {
      record.status = 'sent';
      record.sentAt = Date.now();
    } else if (record.expiresAt > Date.now()) {
      record.awaitingApproval = false;
      record.approvalDraft = null;
    } else {
      record.status = 'expired';
      record.expiredAt = Date.now();
    }
    record.updatedAt = Date.now();
    return { changed: true, value: true };
  });
}

async function releaseClaim(scope, id, token) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.claimToken !== token || record.sendingToken) {
      return { changed: false, value: false };
    }
    delete record.claimToken;
    delete record.claimMessageId;
    delete record.claimedAt;
    record.updatedAt = Date.now();
    return { changed: true, value: true };
  });
}

async function saveApprovalDraft(scope, id, token, draft, messageId) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.status !== 'pending' || record.claimToken !== token ||
        !record.approvalRequired || record.expiresAt <= Date.now()) {
      return { changed: false, value: false };
    }
    delete record.claimToken;
    delete record.claimMessageId;
    delete record.claimedAt;
    record.awaitingApproval = true;
    record.approvalDraft = draft;
    record.triggerMessageId = String(messageId || '');
    record.updatedAt = Date.now();
    return { changed: true, value: true };
  });
}

async function beginApprovalSend(scope, id) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.status !== 'pending' || !record.awaitingApproval ||
        !record.approvalDraft || record.sendingToken) {
      throw errorWithStatus('This override is not waiting for approval.', 409);
    }
    const token = crypto.randomUUID();
    record.sendingToken = token;
    record.sendingAt = Date.now();
    record.updatedAt = Date.now();
    return { changed: true, value: { token, override: publicOverride(record) } };
  });
}

async function completeApprovalSend(scope, id, token, sent) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.sendingToken !== token) return { changed: false, value: false };
    delete record.sendingToken;
    delete record.sendingAt;
    if (sent) {
      record.status = 'sent';
      record.sentAt = Date.now();
      record.awaitingApproval = false;
      record.approvalDraft = null;
    }
    record.updatedAt = Date.now();
    return { changed: true, value: true };
  });
}

async function edit(scope, id, { type, content, expiresInMinutes, approvalRequired }) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.status !== 'pending' || record.sendingToken) {
      throw errorWithStatus('Pending override not found or currently sending.', 409);
    }
    const nextType = type === undefined ? record.type : type;
    const nextContent = content === undefined ? record.content : content;
    const nextApproval = approvalRequired === undefined ? record.approvalRequired : approvalRequired;
    const nextExpiry = expiresInMinutes === undefined
      ? Math.ceil((record.expiresAt - Date.now()) / 60000)
      : expiresInMinutes;
    if (!['exact', 'instruction'].includes(nextType) ||
        typeof nextContent !== 'string' || !nextContent.trim() ||
        nextContent.length > (nextType === 'exact' ? 4000 : 2000) ||
        typeof nextApproval !== 'boolean' || (nextType === 'exact' && nextApproval) ||
        !Number.isInteger(nextExpiry) || nextExpiry < 1 || nextExpiry > 43200) {
      throw errorWithStatus('Override update is invalid.', 400);
    }
    record.type = nextType;
    record.content = nextContent;
    record.approvalRequired = nextApproval;
    record.expiresAt = Date.now() + nextExpiry * 60000;
    record.awaitingApproval = false;
    record.approvalDraft = null;
    delete record.triggerMessageId;
    delete record.claimToken;
    delete record.claimMessageId;
    delete record.claimedAt;
    record.updatedAt = Date.now();
    return { changed: true, value: publicOverride(record) };
  });
}

async function cancel(scope, id) {
  return mutate((data) => {
    const record = data.overrides.find((item) =>
      item.scope === String(scope) && item.id === String(id)
    );
    if (!record || record.status !== 'pending') {
      throw errorWithStatus('Pending override not found.', 404);
    }
    if (record.sendingToken) {
      throw errorWithStatus('This override is already being sent and cannot be cancelled.', 409);
    }
    record.status = 'cancelled';
    record.cancelledAt = Date.now();
    record.awaitingApproval = false;
    record.approvalDraft = null;
    delete record.claimToken;
    delete record.claimMessageId;
    delete record.claimedAt;
    record.updatedAt = Date.now();
    return { changed: true, value: publicOverride(record) };
  });
}

async function setPaused(scope, chat, paused) {
  return mutate((data) => {
    const key = scopeKey(scope, chat);
    const existing = data.pausedConversations.find((item) => item.key === key);
    if (paused && !existing) {
      data.pausedConversations.push({ key, scope: String(scope), chat: String(chat), updatedAt: Date.now() });
      return { changed: true, value: true };
    }
    if (!paused && existing) {
      data.pausedConversations = data.pausedConversations.filter((item) => item.key !== key);
      return { changed: true, value: false };
    }
    return { changed: false, value: Boolean(existing) };
  });
}

async function isPaused(scope, chat) {
  return mutate((data) => ({
    changed: false,
    value: data.pausedConversations.some((item) => item.key === scopeKey(scope, chat))
  }));
}

module.exports = {
  create,
  list,
  claimNext,
  beginClaimSend,
  completeClaim,
  releaseClaim,
  saveApprovalDraft,
  beginApprovalSend,
  completeApprovalSend,
  edit,
  cancel,
  setPaused,
  isPaused
};
