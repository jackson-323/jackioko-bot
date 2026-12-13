const express = require('express');
const training = require('../../modules/training');
const personality = require('../../modules/assistant/personality');
const whatsappSessionManager = require('../whatsapp/session-manager');
const accountAiSettings = require('../../modules/account-ai-settings');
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
