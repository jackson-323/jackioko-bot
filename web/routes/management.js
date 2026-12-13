const express = require('express');
const training = require('../../modules/training');
const personality = require('../../modules/assistant/personality');
const whatsappSessionManager = require('../whatsapp/session-manager');
const accountAiSettings = require('../../modules/account-ai-settings');
const replyOverrides = require('../../modules/manual-reply-overrides');
const cohere = require('../../lib/cohere');
const { collectMessages } = require('./archive');
const { logError } = require('../../lib/logger');

const router = express.Router();

function authenticate(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ success: false, error: 'You must be logged in.' });
  }
  next();
}

router.use(authenticate);

function getScope(req, numberId) {
  return JSON.stringify(['web', req.session.userId, numberId || req.query.numberId || 'default']);
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch((error) => {
    logError('Management API request failed', error);
    if (res.headersSent) return next(error);
    const statusCode = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : 500;
    return res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Management request failed.' : error.message
    });
  });
}

function getBody(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    const error = new Error('Request body must be a JSON object.');
    error.statusCode = 400;
    throw error;
  }
  return req.body;
}

function getNumberId(req, body = null) {
  const numberId = String(body?.numberId || req.query.numberId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(numberId)) {
    const error = new Error('A valid WhatsApp account number is required.');
    error.statusCode = 400;
    throw error;
  }
  return numberId;
}

function getOwnedSession(req, numberId) {
  const session = whatsappSessionManager.getSession(req.session.userId, numberId);
  if (!session || String(session.userId) !== String(req.session.userId)) {
    const error = new Error('WhatsApp account not found.');
    error.statusCode = 404;
    throw error;
  }
  return session;
}

function validConversationJid(chat) {
  return typeof chat === 'string' &&
    /^[A-Za-z0-9._:-]{3,128}@(s\.whatsapp\.net|lid|g\.us)$/.test(chat);
}

async function getConversationMessages(session, chat) {
  if (!validConversationJid(chat)) {
    const error = new Error('A valid conversation ID is required.');
    error.statusCode = 400;
    throw error;
  }
  if (!session.memory?.memoryRoot) {
    const error = new Error('Conversation archive is unavailable.');
    error.statusCode = 503;
    throw error;
  }
  const messages = await collectMessages(session.memory.memoryRoot, {
    search: '',
    sender: null,
    chat,
    from: null,
    to: null
  });
  if (!messages.length) {
    const error = new Error('Conversation not found for this WhatsApp account.');
    error.statusCode = 404;
    throw error;
  }
  return messages;
}

function getConversationName(session, chat, messages) {
  const socket = session.socket;
  if (chat.endsWith('@g.us')) {
    return socket?.store?.groups?.[chat]?.subject ||
      socket?.store?.contacts?.[chat]?.name ||
      messages.find((message) => message.groupName)?.groupName ||
      chat;
  }
  const contact = socket?.store?.contacts?.[chat] || {};
  return contact.name || contact.notify || contact.vname ||
    messages.find((message) => message.senderName)?.senderName ||
    chat.split('@')[0];
}

router.get('/overview', asyncRoute(async (req, res) => {
  const sessions = whatsappSessionManager.getAllSessionStatuses(req.session.userId);
  const data = [];
  for (const session of sessions) {
    data.push({
      numberId: session.numberId,
      status: session.status,
      connected: Boolean(session.connected),
      number: session.number || null,
      lastConnectedAt: session.lastConnectedAt || null,
      reconnecting: Boolean(session.reconnecting)
    });
  }
  const examples = await training.list(getScope(req));
  const aiSettings = accountAiSettings.get(getScope(req));
  res.json({
    success: true,
    data: {
      accounts: data,
      trainingExamples: examples.length,
      approvedExamples: examples.filter((item) => item.status === 'approved').length,
      pendingExamples: examples.filter((item) => item.status === 'pending').length,
      aiEnabled: aiSettings.enabled && aiSettings.automation.autoReplies
    }
  });
}));

router.get('/conversations', asyncRoute(async (req, res) => {
  const numberId = getNumberId(req);
  const session = getOwnedSession(req, numberId);
  if (!session.memory?.memoryRoot) {
    const error = new Error('Conversation archive is unavailable.');
    error.statusCode = 503;
    throw error;
  }
  const allMessages = await collectMessages(session.memory.memoryRoot, {
    search: '',
    sender: null,
    chat: null,
    from: null,
    to: null
  });
  const conversations = new Map();
  for (const message of allMessages) {
    const chat = String(message.chat || '');
    if (!validConversationJid(chat)) continue;
    const current = conversations.get(chat);
    if (!current) {
      conversations.set(chat, { latest: message, messages: [message] });
    } else {
      current.messages.push(message);
      if (Number(message.timestamp || 0) > Number(current.latest.timestamp || 0)) {
        current.latest = message;
      }
    }
  }
  const search = String(req.query.search || '').trim().toLowerCase();
  const data = [...conversations.entries()]
    .map(([chat, value]) => ({
      chat,
      kind: chat.endsWith('@g.us') ? 'group' : 'private',
      displayName: getConversationName(session, chat, value.messages),
      lastMessage: String(value.latest.text || ''),
      timestamp: value.latest.timestamp ?? null
    }))
    .filter((item) => !search ||
      String(item.displayName).toLowerCase().includes(search) ||
      item.chat.toLowerCase().includes(search) ||
      item.lastMessage.toLowerCase().includes(search))
    .sort((left, right) => Number(right.timestamp || 0) - Number(left.timestamp || 0))
    .slice(0, 100);
  res.json({ success: true, data: { numberId, conversations: data } });
}));

router.get('/conversations/:chat/messages', asyncRoute(async (req, res) => {
  const numberId = getNumberId(req);
  const session = getOwnedSession(req, numberId);
  const chat = String(req.params.chat || '');
  const messages = await getConversationMessages(session, chat);
  res.json({
    success: true,
    data: {
      numberId,
      chat,
      displayName: getConversationName(session, chat, messages),
      messages: messages.slice(0, 100).reverse()
    }
  });
}));

router.post('/messages/send', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  await getConversationMessages(session, body.chat);
  const data = await whatsappSessionManager.sendManualMessage(
    req.session.userId,
    numberId,
    {
      chat: body.chat,
      text: body.text,
      idempotencyKey: body.idempotencyKey
    }
  );
  res.json({ success: true, data });
}));

router.post('/messages/draft', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  const messages = await getConversationMessages(session, body.chat);
  const settingsScope = getScope(req, numberId);
  const context = messages
    .slice(0, 40)
    .reverse()
    .filter((message) => typeof message.text === 'string' && message.text.trim())
    .map((message) => ({
      role: message.fromMe ? 'assistant' : 'user',
      content: message.text
    }));
  const draft = await cohere.generateDraft({
    scope: settingsScope,
    context,
    instructions: body.instructions || '',
    sourceDraft: body.sourceDraft || '',
    transform: body.transform || 'rewrite'
  });
  res.json({ success: true, data: { numberId, chat: body.chat, draft } });
}));

router.get('/overrides', asyncRoute(async (req, res) => {
  const numberId = getNumberId(req);
  const session = getOwnedSession(req, numberId);
  const scope = getScope(req, numberId);
  const chat = req.query.chat ? String(req.query.chat) : null;
  if (chat && !validConversationJid(chat)) {
    const error = new Error('A valid conversation ID is required.');
    error.statusCode = 400;
    throw error;
  }
  if (chat) await getConversationMessages(session, chat);
  res.json({ success: true, data: await replyOverrides.list(scope, chat) });
}));

router.post('/overrides', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  await getConversationMessages(session, body.chat);
  const data = await replyOverrides.create(getScope(req, numberId), body.chat, {
    type: body.type,
    content: body.content,
    expiresInMinutes: body.expiresInMinutes,
    approvalRequired: body.approvalRequired === undefined ? false : body.approvalRequired
  });
  res.status(201).json({ success: true, data });
}));

router.patch('/overrides/:id', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  const scope = getScope(req, numberId);
  const existing = (await replyOverrides.list(scope)).find((item) => item.id === req.params.id);
  if (!existing) {
    const error = new Error('Pending override not found.');
    error.statusCode = 404;
    throw error;
  }
  await getConversationMessages(session, existing.chat);
  const data = await replyOverrides.edit(scope, req.params.id, body);
  res.json({ success: true, data });
}));

router.delete('/overrides/:id', asyncRoute(async (req, res) => {
  const numberId = getNumberId(req);
  const session = getOwnedSession(req, numberId);
  const scope = getScope(req, numberId);
  const existing = (await replyOverrides.list(scope)).find((item) => item.id === req.params.id);
  if (!existing) {
    const error = new Error('Pending override not found.');
    error.statusCode = 404;
    throw error;
  }
  await getConversationMessages(session, existing.chat);
  const data = await replyOverrides.cancel(scope, req.params.id);
  res.json({ success: true, data });
}));

router.post('/overrides/:id/approve', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  const begun = await replyOverrides.beginApprovalSend(getScope(req, numberId), req.params.id);
  try {
    await getConversationMessages(session, begun.override.chat);
    const data = await whatsappSessionManager.sendManualMessage(
      req.session.userId,
      numberId,
      {
        chat: begun.override.chat,
        text: begun.override.approvalDraft,
        idempotencyKey: body.idempotencyKey
      }
    );
    await replyOverrides.completeApprovalSend(
      getScope(req, numberId),
      req.params.id,
      begun.token,
      true
    );
    res.json({ success: true, data });
  } catch (error) {
    await replyOverrides.completeApprovalSend(
      getScope(req, numberId),
      req.params.id,
      begun.token,
      false
    );
    throw error;
  }
}));

router.put('/conversations/:chat/automation', asyncRoute(async (req, res) => {
  const body = getBody(req);
  const numberId = getNumberId(req, body);
  const session = getOwnedSession(req, numberId);
  await getConversationMessages(session, req.params.chat);
  if (typeof body.paused !== 'boolean') {
    const error = new Error('paused must be a boolean.');
    error.statusCode = 400;
    throw error;
  }
  const scope = getScope(req, numberId);
  await replyOverrides.setPaused(scope, req.params.chat, body.paused);
  res.json({
    success: true,
    data: { paused: await replyOverrides.isPaused(scope, req.params.chat) }
  });
}));

router.get('/conversations/:chat/automation', asyncRoute(async (req, res) => {
  const numberId = getNumberId(req);
  const session = getOwnedSession(req, numberId);
  const chat = String(req.params.chat || '');
  await getConversationMessages(session, chat);
  res.json({
    success: true,
    data: { paused: await replyOverrides.isPaused(getScope(req, numberId), chat) }
  });
}));

router.get('/training', asyncRoute(async (req, res) => {
  const scope = getScope(req);
  res.json({ success: true, data: await training.list(scope) });
}));

router.post('/training', async (req, res) => {
  try {
    const example = await training.upsert(getScope(req), getBody(req));
    res.status(201).json({ success: true, data: example });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Unable to save training example.' : error.message
    });
  }
});

router.post('/training/import', async (req, res) => {
  try {
    const body = getBody(req);
    const result = await training.importConversation(getScope(req), body.conversation, {
      assistantName: body.assistantName,
      userName: body.userName
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Unable to import conversation.' : error.message
    });
  }
});

router.put('/training/:id', async (req, res) => {
  try {
    const scope = getScope(req);
    const body = getBody(req);
    const existing = (await training.list(scope)).find((item) => item.id === req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Training example not found.' });
    }
    const example = await training.upsert(scope, { ...existing, ...body }, req.params.id);
    res.json({ success: true, data: example });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Unable to update training example.' : error.message
    });
  }
});

router.delete('/training/:id', asyncRoute(async (req, res) => {
  const removed = await training.remove(getScope(req), req.params.id);
  res.json({ success: true, removed });
}));

router.get('/personality', asyncRoute(async (req, res) => {
  const scope = getScope(req);
  res.json({ success: true, data: await personality.getProfileForScope(scope) });
}));

router.put('/personality', asyncRoute(async (req, res) => {
  const scope = getScope(req);
  const body = getBody(req);
  const allowedFields = [
    'ownerName', 'preferredLanguage', 'greetingStyle', 'emojiUsage',
    'sentenceLength', 'humourLevel', 'professionalTone', 'slangLevel',
    'replyLength', 'conversationStyle', 'writingTone'
  ];
  const updates = {};
  for (const field of allowedFields) {
    if (body[field] !== undefined) updates[field] = body[field];
  }
  const data = await personality.setProfile(updates, scope);
  res.json({ success: true, data });
}));

router.get('/settings', asyncRoute(async (req, res) => {
  const scope = getScope(req);
  res.json({
    success: true,
    data: {
      ...accountAiSettings.get(scope),
      legacyPersonality: await personality.getProfileForScope(scope)
    }
  });
}));

router.put('/settings', async (req, res) => {
  try {
    const scope = getScope(req);
    const body = getBody(req);
    const updates = { ...body };
    delete updates.legacyPersonality;
    if (updates.personality) {
      const { personality: oldPersonality, ...otherUpdates } = updates;
      updates.ai = {
        ...(otherUpdates.ai || {}),
        ...(oldPersonality.preferredLanguage !== undefined ? { language: oldPersonality.preferredLanguage } : {}),
        ...(oldPersonality.writingTone !== undefined ? { tone: oldPersonality.writingTone } : {}),
        ...(oldPersonality.conversationStyle !== undefined ? { style: oldPersonality.conversationStyle } : {}),
        ...(oldPersonality.replyLength !== undefined ? { replyLength: oldPersonality.replyLength } : {})
      };
      Object.assign(updates, otherUpdates);
    }
    const settings = await accountAiSettings.set(scope, updates);
    res.json({ success: true, data: settings });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Unable to save account settings.' : error.message
    });
  }
});

module.exports = router;
