const config = require('../config');
const { readJson } = require('./database');
const { logInfo } = require('./logger');

const API_URL = 'https://api.cohere.com/v2/chat';
const MODEL = 'command-a-03-2025';
const MAX_HISTORY_MESSAGES = 12;
const MAX_CONVERSATIONS = 500;
const MAX_SEEN_MESSAGES = 2000;
const REQUEST_TIMEOUT_MS = 20000;

const conversations = new Map();
const inFlight = new Map();
const seenMessages = new Map();
const conversationTails = new Map();
let missingKeyLogged = false;

function getMessageKey(message) {
  const timestamp = message.raw?.messageTimestamp || '';
  return message.id || `${message.sender}:${timestamp}:${message.text}`;
}

function getBotNumber(sock) {
  return String(sock.user?.id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function isEligible(sock, message) {
  if (!message || message.fromMe || typeof message.text !== 'string') return false;
  if (!['conversation', 'extendedTextMessage'].includes(message.type)) return false;

  const chat = String(message.chat || '');
  if (chat === 'status@broadcast' || /@(broadcast|newsletter)$/.test(chat)) return false;

  const isGroup = chat.endsWith('@g.us');
  if (!isGroup && !/@(?:s\.whatsapp\.net|lid)$/.test(chat)) return false;

  const text = message.text.trim();
  if (!text) return false;

  const prefix = String(readJson('settings.json').prefix || config.prefix);
  if (prefix && text.startsWith(prefix)) return false;

  if (isGroup) {
    const botNumber = getBotNumber(sock);
    if (!botNumber || !(message.mentions || []).some((jid) => (
      String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') === botNumber
    ))) {
      return false;
    }
  }

  return true;
}

function rememberSeen(key) {
  seenMessages.set(key, Date.now());
  if (seenMessages.size > MAX_SEEN_MESSAGES) {
    const oldestKey = seenMessages.keys().next().value;
    seenMessages.delete(oldestKey);
  }
}

function getConversation(key) {
  let history = conversations.get(key);
  if (!history) {
    history = [];
    conversations.set(key, history);
  }
  conversations.delete(key);
  conversations.set(key, history);

  if (conversations.size > MAX_CONVERSATIONS) {
    const oldestKey = conversations.keys().next().value;
    conversations.delete(oldestKey);
  }

  return history;
}

async function generateAndSend(sock, message, conversationKey, isCurrent) {
  if (isCurrent && !isCurrent()) return false;

  const apiKey = process.env.COHERE_API_KEY;
  if (!apiKey) {
    if (!missingKeyLogged) {
      logInfo('[COHERE] automatic replies disabled: COHERE_API_KEY is not configured');
      missingKeyLogged = true;
    }
    return false;
  }

  const history = getConversation(conversationKey);
  const messages = [
    { role: 'system', content: 'You are a helpful WhatsApp assistant. Reply naturally and concisely.' },
    ...history,
    { role: 'user', content: message.text.trim() }
  ];

  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model: MODEL, messages, max_tokens: 300 }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      logInfo(`[COHERE] chat request failed with HTTP ${response.status}`);
      return false;
    }

    const result = await response.json();
    const reply = (result.message?.content || [])
      .filter((item) => item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim();

    if (!reply) {
      logInfo('[COHERE] chat response contained no text');
      return false;
    }

    if (isCurrent && !isCurrent()) return false;

    await sock.sendMessage(message.chat, { text: reply }, { quoted: message.raw });
    history.push(
      { role: 'user', content: message.text.trim() },
      { role: 'assistant', content: reply }
    );
    if (history.length > MAX_HISTORY_MESSAGES) {
      history.splice(0, history.length - MAX_HISTORY_MESSAGES);
    }
    logInfo('[COHERE] automatic reply sent');
    return true;
  } catch (error) {
    const reason = error.name === 'TimeoutError' || error.name === 'AbortError'
      ? 'request timed out'
      : 'request or reply failed';
    logInfo(`[COHERE] ${reason}`);
    return false;
  }
}

function replyToIncoming(sock, message, { scope = 'main', isCurrent } = {}) {
  try {
    if (!isEligible(sock, message)) return Promise.resolve(false);
  } catch (error) {
    logInfo(`[COHERE] message eligibility check failed (${error.name || 'Error'})`);
    return Promise.resolve(false);
  }

  const key = JSON.stringify([scope, message.chat, getMessageKey(message)]);
  if (seenMessages.has(key)) return Promise.resolve(false);
  if (inFlight.has(key)) return inFlight.get(key);

  const conversationKey = JSON.stringify([scope, message.chat]);
  const previous = conversationTails.get(conversationKey) || Promise.resolve();
  const task = previous
    .then(() => generateAndSend(sock, message, conversationKey, isCurrent))
    .catch((error) => {
      logInfo(`[COHERE] reply processing failed (${error.name || 'Error'})`);
      return false;
    });
  inFlight.set(key, task);
  conversationTails.set(conversationKey, task);

  task.finally(() => {
    inFlight.delete(key);
    if (conversationTails.get(conversationKey) === task) {
      conversationTails.delete(conversationKey);
    }
    rememberSeen(key);
  }).catch(() => {});

  return task;
}

module.exports = { replyToIncoming };
