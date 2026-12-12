const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const training = require('../../modules/training');
const personality = require('../../modules/assistant/personality');
const whatsappSessionManager = require('../whatsapp/session-manager');
const { listArchiveMessages } = require('../../lib/turso-repository');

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

router.get('/overview', async (req, res) => {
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
  res.json({ success: true, data: { accounts: data, trainingExamples: (await training.list(getScope(req))).length } });
});

router.get('/training', async (req, res) => {
  const scope = getScope(req);
  res.json({ success: true, data: await training.list(scope) });
});

router.post('/training', async (req, res) => {
  try {
    const example = await training.upsert(getScope(req), req.body);
    res.status(201).json({ success: true, data: example });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, error: error.message });
  }
});

router.put('/training/:id', async (req, res) => {
  try {
    const scope = getScope(req);
    const existing = (await training.list(scope)).find((item) => item.id === req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Training example not found.' });
    }
    const example = await training.upsert(scope, { ...existing, ...req.body }, req.params.id);
    res.json({ success: true, data: example });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, error: error.message });
  }
});

router.delete('/training/:id', async (req, res) => {
  const removed = await training.remove(getScope(req), req.params.id);
  res.json({ success: true, removed });
});

router.get('/personality', async (req, res) => {
  const scope = getScope(req);
  res.json({ success: true, data: await personality.getProfileForScope(scope) });
});

router.put('/personality', async (req, res) => {
  const scope = getScope(req);
  const data = await personality.setProfile(req.body, scope);
  res.json({ success: true, data });
});

module.exports = router;
