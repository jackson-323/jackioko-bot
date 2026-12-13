const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');

const FILE = process.env.JACKIOKO_TRAINING_FILE ||
  path.join(process.cwd(), 'database', 'training-examples.json');
let mutationQueue = Promise.resolve();

async function readStore() {
  await fs.ensureDir(path.dirname(FILE));
  try {
    const stored = await fs.readJson(FILE);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('Training data file has an invalid shape.');
    }
    return stored;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function writeStore(store) {
  await fs.ensureDir(path.dirname(FILE));
  const temp = `${FILE}.${process.pid}.tmp`;
  await fs.writeJson(temp, store, { spaces: 2 });
  await fs.move(temp, FILE, { overwrite: true });
}

function mutateStore(mutate) {
  const operation = mutationQueue.then(async () => {
    const store = await readStore();
    const result = mutate(store);
    if (result.write !== false) await writeStore(store);
    return result.value;
  });
  mutationQueue = operation.catch(() => {});
  return operation;
}

function safeScope(scope) {
  return crypto.createHash('sha256').update(String(scope || 'main')).digest('hex');
}

function getScopedEntries(store, scope) {
  return store[safeScope(scope)] || {};
}

function tokenize(text) {
  const ignored = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from',
    'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'the',
    'this', 'to', 'was', 'we', 'what', 'when', 'where', 'which', 'who', 'why',
    'with', 'you', 'your'
  ]);
  return String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]{2,}/gu)?.filter((word) => !ignored.has(word)) || [];
}

function scoreExample(query, example) {
  const queryTokens = tokenize(query);
  const exampleTokens = tokenize(example.original);
  if (!queryTokens.length || !exampleTokens.length) return 0;
  const querySet = new Set(queryTokens);
  const exampleSet = new Set(exampleTokens);
  let overlap = 0;
  for (const token of querySet) {
    if (exampleSet.has(token)) overlap += 1;
  }
  const coverage = overlap / querySet.size;
  const union = new Set([...querySet, ...exampleSet]).size;
  const jaccard = overlap / union;
  const phraseMatch = String(query || '').trim().toLowerCase() ===
    String(example.original || '').trim().toLowerCase();
  return (phraseMatch ? 0.5 : 0) + (coverage * 0.35) + (jaccard * 0.15);
}

function retrieveApprovedExamples(scope, query, limit = 4) {
  let store;
  try {
    store = fs.readJsonSync(FILE);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return Object.values(getScopedEntries(store || {}, scope))
    .filter((example) => example.status === 'approved')
    .map((example) => ({ example, score: scoreExample(query, example) }))
    .filter((match) => match.score >= 0.2)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((match) => match.example);
}

async function list(scope) {
  const store = await readStore();
  return Object.values(getScopedEntries(store, scope)).sort((a, b) =>
    String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

async function upsert(scope, input, id) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const error = new Error('Training example must be an object.');
    error.statusCode = 400;
    throw error;
  }
  const original = String(input.original || input.input || '').trim();
  const preferred = String(input.preferred || input.response || '').trim();
  if (!original || !preferred) {
    const error = new Error('original and preferred are required');
    error.statusCode = 400;
    throw error;
  }

  return mutateStore((store) => {
    const key = safeScope(scope);
    store[key] = store[key] || {};
    const exampleId = id || crypto.randomUUID();
    const now = new Date().toISOString();
    const existing = store[key][exampleId] || {};
    const example = {
      ...existing,
      id: exampleId,
      accountScope: key,
      original: original.slice(0, 4000),
      preferred: preferred.slice(0, 4000),
      category: String(input.category || existing.category || 'general').slice(0, 100),
      source: String(input.source || existing.source || 'dashboard').slice(0, 100),
      status: ['pending', 'approved', 'rejected'].includes(input.status)
        ? input.status
        : (existing.status || 'pending'),
      createdAt: existing.createdAt || now,
      updatedAt: now
    };
    store[key][exampleId] = example;
    return { value: example };
  });
}

async function importConversation(scope, text, { assistantName = '', userName = '' } = {}) {
  const source = String(text || '');
  if (!source.trim()) {
    const error = new Error('Paste a conversation to import.');
    error.statusCode = 400;
    throw error;
  }
  if (source.length > 100000) {
    const error = new Error('Conversation must be 100,000 characters or fewer.');
    error.statusCode = 413;
    throw error;
  }

  const explicitAssistant = new Set(['assistant', 'ai', 'bot', 'you', 'me', 'owner', 'agent']);
  const explicitUser = new Set(['user', 'human', 'contact', 'customer']);
  const normalizeSpeaker = (value) => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (assistantName) explicitAssistant.add(normalizeSpeaker(assistantName));
  if (userName) explicitUser.add(normalizeSpeaker(userName));

  const speakerTurns = [];
  for (const line of source.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const match = clean.match(/^(?:\d{1,4}[./-]\d{1,2}[./-]\d{2,4},?\s+\d{1,2}:\d{2}(?:\s*[ap]m)?\s*[-–]\s*)([^:\r\n]{1,80}):\s*(.*)$/i)
      || clean.match(/^\[[^\]]{3,40}\]\s*([^:\r\n]{1,80}):\s*(.*)$/)
      || clean.match(/^([^:\r\n]{1,80}):\s*(.*)$/);
    if (match) {
      const speaker = match[1].trim();
      const body = match[2].trim();
      if (body) speakerTurns.push({ speaker, text: body });
      continue;
    }
    if (speakerTurns.length) {
      speakerTurns[speakerTurns.length - 1].text += ` ${clean}`;
    }
  }

  const participants = [...new Set(speakerTurns.map((turn) => turn.speaker))];
  if (participants.length === 2) {
    const knownAssistant = participants.find((name) => explicitAssistant.has(normalizeSpeaker(name)));
    const knownUser = participants.find((name) => explicitUser.has(normalizeSpeaker(name)));
    if (knownAssistant) {
      for (const name of participants) {
        if (name !== knownAssistant) explicitUser.add(normalizeSpeaker(name));
      }
    } else if (knownUser) {
      for (const name of participants) {
        if (name !== knownUser) explicitAssistant.add(normalizeSpeaker(name));
      }
    } else if (!assistantName) {
      explicitUser.add(normalizeSpeaker(participants[0]));
      explicitAssistant.add(normalizeSpeaker(participants[1]));
    }
  }

  const turns = speakerTurns.map((turn) => {
    const speaker = normalizeSpeaker(turn.speaker);
    const role = explicitAssistant.has(speaker) ? 'assistant'
      : explicitUser.has(speaker) ? 'user'
        : null;
    return { ...turn, role };
  });
  const pairs = [];
  let pendingUser = null;
  for (const turn of turns) {
    if (turn.role === 'user') {
      pendingUser = turn.text;
    } else if (turn.role === 'assistant' && pendingUser) {
      pairs.push({ original: pendingUser, preferred: turn.text });
      pendingUser = null;
    }
  }

  return mutateStore((store) => {
    const key = safeScope(scope);
    store[key] = store[key] || {};
    const seenPairs = new Set(Object.values(store[key]).map((example) =>
      `${String(example.original || '').trim().toLowerCase()}\0${String(example.preferred || '').trim().toLowerCase()}`));
    const uniquePairs = pairs.filter(({ original, preferred }) => {
      const pairKey = `${original.trim().toLowerCase()}\0${preferred.trim().toLowerCase()}`;
      if (seenPairs.has(pairKey)) return false;
      seenPairs.add(pairKey);
      return true;
    });
    const selected = uniquePairs.slice(0, 100);
    const now = new Date().toISOString();
    const created = selected.map(({ original, preferred }) => ({
      id: crypto.randomUUID(),
      accountScope: key,
      original: original.slice(0, 4000),
      preferred: preferred.slice(0, 4000),
      category: 'conversation',
      source: 'conversation_import',
      status: 'approved',
      createdAt: now,
      updatedAt: now
    }));
    for (const example of created) store[key][example.id] = example;
    return {
      write: created.length > 0,
      value: {
        imported: created.length,
        totalPairs: pairs.length,
        duplicatesSkipped: pairs.length - uniquePairs.length,
        truncated: uniquePairs.length > selected.length,
        examples: created
      }
    };
  });
}

async function remove(scope, id) {
  return mutateStore((store) => {
    const key = safeScope(scope);
    if (!store[key]?.[id]) return { write: false, value: false };
    delete store[key][id];
    return { value: true };
  });
}

async function approvedExamples(scope, limit = 6) {
  const examples = await list(scope);
  return examples.filter((example) => example.status === 'approved').slice(0, limit);
}

module.exports = {
  list,
  upsert,
  remove,
  importConversation,
  approvedExamples,
  retrieveApprovedExamples,
  safeScope
};
