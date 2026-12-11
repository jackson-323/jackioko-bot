const crypto = require('crypto');
const path = require('path');
const fs = require('fs-extra');
const config = require('../config');
const { readJson } = require('./database');
const { logInfo } = require('./logger');

const PROFILE_FILE = process.env.COHERE_STYLE_PROFILE_FILE ||
  path.join(config.databaseDir, 'cohere-style-profiles.json');
const GENERATED_FILE = process.env.COHERE_GENERATED_IDS_FILE ||
  path.join(path.dirname(PROFILE_FILE), `${path.basename(PROFILE_FILE)}.generated-ids.json`);
const GENERATED_TTL_MS = 2 * 60 * 1000;
const MAX_GENERATED_FINGERPRINTS = 10000;
const EXPRESSION_PATTERNS = [
  ['hey', /\bhey\b/i],
  ['hi', /\bhi\b/i],
  ['hello', /\bhello\b/i],
  ['thanks', /\bthanks?\b/i],
  ['thank you', /\bthank you\b/i],
  ['okay', /\bokay\b|\bok\b/i],
  ['sure', /\bsure\b/i],
  ['yep', /\byep\b|\byup\b/i],
  ['yeah', /\byeah\b/i],
  ['lol', /\blol\b|\blmao\b/i],
  ['haha', /\bhaha+\b|\bhehe+\b/i],
  ['no worries', /\bno worries\b/i],
  ['all good', /\ball good\b|\bit.s fine\b/i],
  ['let me know', /\blet me know\b|\bkeep me posted\b/i],
  ['good morning', /\bgood morning\b/i],
  ['good night', /\bgood night\b|\btalk soon\b|\bsee you\b/i]
];
const FORMAL_WORDS = /\b(please|kindly|regards|sincerely|appreciate|would you|could you)\b/gi;
const CASUAL_WORDS = /\b(hey|yeah|yep|yup|lol|haha|gonna|wanna|bro|btw|tho)\b/gi;

const profiles = new Map();
const generatedIds = new Map();
const generatedFingerprints = new Map();
const installedSockets = new WeakSet();
let loaded = false;
let profileLoad = null;
let persistQueue = Promise.resolve();
let generatedIdsLoaded = false;
let generatedIdsLoad = null;
let generatedIdsPersistQueue = Promise.resolve();

function createProfile() {
  return {
    messages: 0,
    characters: 0,
    words: 0,
    sentences: 0,
    sentenceWords: 0,
    lowercaseStarts: 0,
    uppercaseStarts: 0,
    punctuation: { period: 0, comma: 0, exclamation: 0, question: 0 },
    emojiMessages: 0,
    emojiCount: 0,
    sentenceLengths: { short: 0, medium: 0, long: 0 },
    formality: { formal: 0, casual: 0 },
    expressions: Object.fromEntries(EXPRESSION_PATTERNS.map(([name]) => [name, 0]))
  };
}

function countMatches(text, pattern) {
  return (text.match(pattern) || []).length;
}

function analyzeMessage(text) {
  const words = text.match(/[\p{L}\p{N}']+/gu) || [];
  const sentenceParts = text.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
  const sentenceWords = sentenceParts.reduce((total, sentence) => (
    total + (sentence.match(/[\p{L}\p{N}']+/gu) || []).length
  ), 0);
  const firstLetter = text.match(/\p{L}/u)?.[0];
  const emojis = text.match(/\p{Extended_Pictographic}/gu) || [];

  return {
    length: text.length,
    wordCount: words.length,
    sentenceCount: sentenceParts.length || 1,
    sentenceWords,
    startsLowercase: Boolean(firstLetter && firstLetter === firstLetter.toLowerCase()),
    startsUppercase: Boolean(firstLetter && firstLetter === firstLetter.toUpperCase()),
    punctuation: {
      period: countMatches(text, /\./g),
      comma: countMatches(text, /,/g),
      exclamation: countMatches(text, /!/g),
      question: countMatches(text, /\?/g)
    },
    emojis: emojis.length,
    sentenceLength: words.length <= 8 ? 'short' : words.length <= 20 ? 'medium' : 'long',
    formal: countMatches(text, FORMAL_WORDS),
    casual: countMatches(text, CASUAL_WORDS),
    expressions: EXPRESSION_PATTERNS
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name)
  };
}

function isForwarded(raw) {
  let message = raw?.message || {};
  for (let depth = 0; depth < 5; depth += 1) {
    const forwarded = Object.values(message).some((content) => {
      const context = content?.contextInfo;
      return Boolean(context?.isForwarded || Number(context?.forwardingScore) > 0);
    });
    if (forwarded) return true;

    const wrapper = message.ephemeralMessage ||
      message.viewOnceMessage ||
      message.viewOnceMessageV2 ||
      message.viewOnceMessageV2Extension ||
      message.documentWithCaptionMessage;
    if (!wrapper?.message) return false;
    message = wrapper.message;
  }
  return false;
}

function getOwnerText(message) {
  if (['conversation', 'extendedTextMessage'].includes(message.type) && message.text) {
    return { type: message.type, text: message.text };
  }

  let content = message.raw?.message || {};
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof content.conversation === 'string') {
      return { type: 'conversation', text: content.conversation };
    }
    if (typeof content.extendedTextMessage?.text === 'string') {
      return { type: 'extendedTextMessage', text: content.extendedTextMessage.text };
    }

    const wrapper = content.ephemeralMessage ||
      content.viewOnceMessage ||
      content.viewOnceMessageV2 ||
      content.viewOnceMessageV2Extension ||
      content.documentWithCaptionMessage;
    if (!wrapper?.message) return null;
    content = wrapper.message;
  }
  return null;
}

function profileKey(scope) {
  return String(scope || 'main');
}

function loadProfiles() {
  if (loaded) return Promise.resolve();
  if (profileLoad) return profileLoad;

  profileLoad = (async () => {
    try {
      if (await fs.pathExists(PROFILE_FILE)) {
        const stored = await fs.readJson(PROFILE_FILE);
        for (const [key, profile] of Object.entries(stored)) {
          if (profile && typeof profile === 'object') profiles.set(key, profile);
        }
      }
      loaded = true;
    } catch (error) {
      logInfo(`[COHERE STYLE] profile load failed (${error.name || 'Error'})`);
      throw error;
    } finally {
      profileLoad = null;
    }
  })();

  return profileLoad;
}

function persistProfiles() {
  persistQueue = persistQueue.then(async () => {
    const tempFile = `${PROFILE_FILE}.${process.pid}.tmp`;
    try {
      await fs.ensureDir(path.dirname(PROFILE_FILE));
      await fs.writeJson(tempFile, Object.fromEntries(profiles), { spaces: 2 });
      await fs.move(tempFile, PROFILE_FILE, { overwrite: true });
    } catch (error) {
      try {
        await fs.remove(tempFile);
      } catch (cleanupError) {
        logInfo(`[COHERE STYLE] temporary profile cleanup failed (${cleanupError.name || 'Error'})`);
      }
      logInfo(`[COHERE STYLE] profile save failed (${error.name || 'Error'})`);
    }
  });
  return persistQueue;
}

function fingerprint(scope, chat, text) {
  const digest = crypto.createHash('sha256').update(text).digest('hex');
  return JSON.stringify([scope, chat, digest]);
}

function addGeneratedId(scope, id) {
  if (typeof id !== 'string' || !id) return;
  generatedIds.set(JSON.stringify([scope, id]), true);
}

function loadGeneratedIds() {
  if (generatedIdsLoaded) return Promise.resolve();
  if (generatedIdsLoad) return generatedIdsLoad;

  generatedIdsLoad = (async () => {
    try {
      if (await fs.pathExists(GENERATED_FILE)) {
        const stored = await fs.readJson(GENERATED_FILE);
        for (const [scope, ids] of Object.entries(stored)) {
          if (!Array.isArray(ids)) continue;
          for (const id of ids) addGeneratedId(scope, id);
        }
      }
      generatedIdsLoaded = true;
    } catch (error) {
      logInfo(`[COHERE STYLE] generated-message ID load failed (${error.name || 'Error'})`);
      throw error;
    } finally {
      generatedIdsLoad = null;
    }
  })();

  return generatedIdsLoad;
}

function persistGeneratedIds() {
  generatedIdsPersistQueue = generatedIdsPersistQueue.then(async () => {
    const tempFile = `${GENERATED_FILE}.${process.pid}.tmp`;
    try {
      await loadGeneratedIds();
      const byScope = new Map();
      for (const key of generatedIds.keys()) {
        const [scope, id] = JSON.parse(key);
        let ids = byScope.get(scope);
        if (!ids) {
          ids = [];
          byScope.set(scope, ids);
        }
        ids.push(id);
      }
      await fs.ensureDir(path.dirname(GENERATED_FILE));
      await fs.writeJson(tempFile, Object.fromEntries(byScope), { spaces: 2 });
      await fs.move(tempFile, GENERATED_FILE, { overwrite: true });
    } catch (error) {
      try {
        await fs.remove(tempFile);
      } catch (cleanupError) {
        logInfo(`[COHERE STYLE] generated-ID cleanup failed (${cleanupError.name || 'Error'})`);
      }
      logInfo(`[COHERE STYLE] generated-message ID save failed (${error.name || 'Error'})`);
    }
  });
  return generatedIdsPersistQueue;
}

function rememberGeneratedId(scope, id) {
  addGeneratedId(scope, id);
  void persistGeneratedIds();
}

function pruneGenerated(map, now) {
  for (const [key, entry] of map) {
    if (entry.expiresAt <= now) map.delete(key);
  }
  while (map.size > MAX_GENERATED_FINGERPRINTS) {
    map.delete(map.keys().next().value);
  }
}

function markGenerated(scope, chat, text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const now = Date.now();
  pruneGenerated(generatedFingerprints, now);
  const key = fingerprint(scope, chat, text.trim());
  const existing = generatedFingerprints.get(key);
  generatedFingerprints.set(key, {
    count: (existing?.count || 0) + 1,
    expiresAt: now + GENERATED_TTL_MS
  });
  return key;
}

function removeGeneratedFingerprint(key) {
  if (!key) return;
  const entry = generatedFingerprints.get(key);
  if (!entry) return;
  if (entry.count <= 1) generatedFingerprints.delete(key);
  else generatedFingerprints.set(key, { ...entry, count: entry.count - 1 });
}

function getOutgoingText(content) {
  if (!content || typeof content !== 'object') return '';
  return [content.text, content.caption]
    .filter((part) => typeof part === 'string')
    .join('\n')
    .trim();
}

function installSocket(sock, scope) {
  if (!sock || typeof sock.sendMessage !== 'function' || installedSockets.has(sock)) return;

  const original = sock.sendMessage;
  const wrapped = function (...args) {
    const chat = String(args[0] || '');
    const generatedKey = markGenerated(scope, chat, getOutgoingText(args[1]));
    let result;

    try {
      result = original.apply(this, args);
    } catch (error) {
      removeGeneratedFingerprint(generatedKey);
      throw error;
    }

    return Promise.resolve(result).then((sent) => {
      removeGeneratedFingerprint(generatedKey);
      if (sent?.key?.id) {
        rememberGeneratedId(scope, sent.key.id);
      }
      return sent;
    }, (error) => {
      removeGeneratedFingerprint(generatedKey);
      throw error;
    });
  };

  try {
    sock.sendMessage = wrapped;
    if (sock.sendMessage === wrapped) installedSockets.add(sock);
    else logInfo('[COHERE STYLE] could not instrument outgoing socket messages');
  } catch (error) {
    logInfo(`[COHERE STYLE] could not instrument outgoing socket messages (${error.name || 'Error'})`);
  }
}

function isGeneratedMessage(scope, message) {
  const now = Date.now();
  pruneGenerated(generatedFingerprints, now);

  const idKey = JSON.stringify([scope, message.id]);
  if (message.id && generatedIds.has(idKey)) {
    return true;
  }

  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text) return false;
  const key = fingerprint(scope, message.chat, text);
  const entry = generatedFingerprints.get(key);
  return Boolean(entry);
}

async function observeMessage(sock, message, scope) {
  if (!message?.fromMe) return false;
  await loadGeneratedIds();
  if (isGeneratedMessage(scope, message)) return false;
  if (message.chat === 'status@broadcast' || /@(broadcast|newsletter)$/.test(message.chat || '')) return false;
  if (message.raw?.messageStubType || isForwarded(message.raw)) return false;

  const ownerText = getOwnerText(message);
  if (!ownerText) return false;
  const text = ownerText.text.trim();
  if (!text) return false;
  const prefix = String(readJson('settings.json').prefix || config.prefix);
  if (prefix && text.startsWith(prefix)) return false;

  await loadProfiles();
  const key = profileKey(scope);
  const profile = profiles.get(key) || createProfile();
  const sample = analyzeMessage(text);

  profile.messages += 1;
  profile.characters += sample.length;
  profile.words += sample.wordCount;
  profile.sentences += sample.sentenceCount;
  profile.sentenceWords += sample.sentenceWords;
  if (sample.startsLowercase) profile.lowercaseStarts += 1;
  if (sample.startsUppercase) profile.uppercaseStarts += 1;
  for (const [name, count] of Object.entries(sample.punctuation)) {
    profile.punctuation[name] = (profile.punctuation[name] || 0) + count;
  }
  if (sample.emojis) profile.emojiMessages += 1;
  profile.emojiCount += sample.emojis;
  profile.sentenceLengths[sample.sentenceLength] =
    (profile.sentenceLengths[sample.sentenceLength] || 0) + 1;
  profile.formality.formal += sample.formal;
  profile.formality.casual += sample.casual;
  for (const expression of sample.expressions) {
    profile.expressions[expression] = (profile.expressions[expression] || 0) + 1;
  }
  profiles.set(key, profile);
  await persistProfiles();
  return true;
}

async function getStylePrompt(scope) {
  await loadProfiles();
  const profile = profiles.get(profileKey(scope));
  if (!profile?.messages) return '';

  const count = profile.messages;
  const lowerPercent = Math.round((profile.lowercaseStarts / count) * 100);
  const upperPercent = Math.round((profile.uppercaseStarts / count) * 100);
  const emojiPercent = Math.round((profile.emojiMessages / count) * 100);
  const averageCharacters = Math.round(profile.characters / count);
  const averageWordsPerSentence = profile.sentences
    ? (profile.sentenceWords / profile.sentences).toFixed(1)
    : 'unknown';
  const expressions = Object.entries(profile.expressions || {})
    .filter(([, total]) => total > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 4)
    .map(([name]) => name);
  const punctuation = Object.entries(profile.punctuation || {})
    .filter(([, total]) => total > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 2)
    .map(([name]) => name);
  const sentenceLengths = Object.entries(profile.sentenceLengths || {})
    .filter(([, total]) => total > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 1)
    .map(([name]) => name);
  const tone = profile.formality?.casual > profile.formality?.formal
    ? 'The tone tends to be casual and conversational.'
    : profile.formality?.formal > profile.formality?.casual
      ? 'The tone tends to be more formal and polite.'
      : 'The tone appears balanced and conversational.';

  return [
    `The owner's writing-style profile is based on ${count} manually sent messages.`,
    `Their messages average about ${averageCharacters} characters and ${averageWordsPerSentence} words per sentence.`,
    `${lowerPercent}% begin lowercase and ${upperPercent}% begin uppercase; emojis appear in ${emojiPercent}% of messages.`,
    tone,
    sentenceLengths.length ? `Sentence lengths tend to be ${sentenceLengths[0]}.` : '',
    expressions.length ? `Common expressions include: ${expressions.join(', ')}.` : '',
    punctuation.length ? `Frequent punctuation: ${punctuation.join(', ')}.` : '',
    `Match these general style characteristics without copying previous messages or deliberately introducing mistakes.`
  ].filter(Boolean).join(' ');
}

module.exports = { installSocket, observeMessage, getStylePrompt };
