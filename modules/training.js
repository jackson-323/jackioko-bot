const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');

const FILE = path.join(process.cwd(), 'database', 'training-examples.json');

async function readStore() {
  await fs.ensureDir(path.dirname(FILE));
  try {
    return await fs.readJson(FILE);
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

function safeScope(scope) {
  return String(scope || 'main').replace(/[^A-Za-z0-9:_.-]/g, '_').slice(0, 256);
}

async function list(scope) {
  const store = await readStore();
  return Object.values(store[safeScope(scope)] || {}).sort((a, b) =>
    String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

async function upsert(scope, input, id) {
  const original = String(input.original || input.input || '').trim();
  const preferred = String(input.preferred || input.response || '').trim();
  if (!original || !preferred) {
    const error = new Error('original and preferred are required');
    error.statusCode = 400;
    throw error;
  }

  const store = await readStore();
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
  await writeStore(store);
  return example;
}

async function remove(scope, id) {
  const store = await readStore();
  const key = safeScope(scope);
  if (!store[key]?.[id]) return false;
  delete store[key][id];
  await writeStore(store);
  return true;
}

async function approvedExamples(scope, limit = 6) {
  const examples = await list(scope);
  return examples.filter((example) => example.status === 'approved').slice(0, limit);
}

function approvedExamplesSync(scope, limit = 6) {
  try {
    const store = fs.readJsonSync(FILE, { throws: false }) || {};
    return Object.values(store[safeScope(scope)] || {})
      .filter((example) => example.status === 'approved')
      .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
      .slice(0, limit);
  } catch {
    return [];
  }
}

module.exports = { list, upsert, remove, approvedExamples, approvedExamplesSync, safeScope };
