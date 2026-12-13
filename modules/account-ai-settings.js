const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.JACKIOKO_AI_SETTINGS_FILE ||
  path.join(process.cwd(), 'database', 'account-ai-settings.json');
let mutationQueue = Promise.resolve();

function scopeKey(scope) {
  return crypto.createHash('sha256').update(String(scope || 'main')).digest('hex');
}

function readStoreSync() {
  try {
    return fs.readJsonSync(FILE);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function get(scope) {
  return {
    enabled: true,
    ...(readStoreSync()[scopeKey(scope)] || {})
  };
}

async function set(scope, updates) {
  const operation = mutationQueue.then(async () => {
    const store = readStoreSync();
    const key = scopeKey(scope);
    const current = { enabled: true, ...(store[key] || {}) };
    if (typeof updates.enabled === 'boolean') current.enabled = updates.enabled;
    store[key] = current;
    await fs.ensureDir(path.dirname(FILE));
    const temporary = `${FILE}.${process.pid}.tmp`;
    await fs.writeJson(temporary, store, { spaces: 2 });
    await fs.move(temporary, FILE, { overwrite: true });
    return current;
  });
  mutationQueue = operation.catch(() => {});
  return operation;
}

module.exports = { get, set };
