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
      number: session.number || null
    });
  }
  const examples = await training.list(getScope(req));
  res.json({
    success: true,
    data: {
      accounts: data,
      trainingExamples: examples.length,
      approvedExamples: examples.filter((item) => item.status === 'approved').length,
      pendingExamples: examples.filter((item) => item.status === 'pending').length,
      aiEnabled: accountAiSettings.get(getScope(req)).enabled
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
      personality: await personality.getProfileForScope(scope)
    }
  });
}));

router.put('/settings', async (req, res) => {
  try {
    const scope = getScope(req);
    const body = getBody(req);
    const personalityUpdates = {};
    const allowed = {
      preferredLanguage: (value) => typeof value === 'string' && value.trim().length <= 40,
      writingTone: (value) => ['friendly', 'professional', 'casual', 'warm', 'formal'].includes(value),
      conversationStyle: (value) => ['concise', 'balanced', 'detailed'].includes(value),
      replyLength: (value) => ['short', 'medium', 'long'].includes(value)
    };
    for (const [field, validate] of Object.entries(allowed)) {
      if (body.personality?.[field] !== undefined) {
        if (!validate(body.personality[field])) {
          return res.status(400).json({ success: false, error: `Invalid ${field} setting.` });
        }
        personalityUpdates[field] = body.personality[field];
      }
    }
    const settings = await accountAiSettings.set(scope, body);
    const profile = Object.keys(personalityUpdates).length
      ? await personality.setProfile(personalityUpdates, scope)
      : await personality.getProfileForScope(scope);
    res.json({ success: true, data: { ...settings, personality: profile } });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      error: statusCode === 500 ? 'Unable to save account settings.' : error.message
    });
  }
});

module.exports = router;
