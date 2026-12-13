const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.JACKIOKO_AI_SETTINGS_FILE ||
  path.join(process.cwd(), 'database', 'account-ai-settings.json');
const settingsCache = new Map();
let mutationQueue = Promise.resolve();
let corruptedSettingsFile = false;
let corruptionWarningShown = false;

const DEFAULTS = Object.freeze({
  enabled: true,
  timing: {
    minimumDelaySeconds: 45,
    maximumDelaySeconds: 65,
    randomDelay: true,
    typingIndicator: true,
    typingDurationSeconds: 2,
    followUpDelaySeconds: 1,
    outgoingMessageDelaySeconds: 0.5,
    quietHours: {
      enabled: false,
      start: '22:00',
      end: '08:00',
      timezone: 'UTC'
    }
  },
  ai: {
    language: 'English',
    tone: 'friendly',
    style: 'concise',
    replyLength: 'medium',
    temperature: 0.7,
    contextHistoryMessages: 12,
    maximumResponseTokens: 300,
    greetingBehavior: true,
    followUpBehavior: true,
    askClarifyingQuestions: true,
    useApprovedTrainingExamples: true,
    useConversationMemory: true
  },
  automation: {
    autoReplies: true,
    privateChats: true,
    groupChats: true,
    ignoredContacts: [],
    ignoredGroups: [],
    allowedContacts: [],
    allowedGroups: [],
    preventOwnerMessages: true,
    ignoreStatusBroadcasts: true,
    ignoreUnsupportedTypes: true,
    conversationCooldownSeconds: 0,
    duplicateProtection: true
  },
  notifications: {
    enabled: true,
    sound: false,
    disconnectedSessions: true,
    errors: true
  },
  privacy: {
    hideSensitiveMessagePreviews: false
  },
  performance: {
    automaticDashboardRefresh: true,
    dashboardRefreshIntervalSeconds: 30
  }
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function scopeKey(scope) {
  return crypto.createHash('sha256').update(String(scope || 'main')).digest('hex');
}

function readStoreSync() {
  try {
    const stored = fs.readJsonSync(FILE);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error('Settings file has an invalid shape.');
    }
    return stored;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    corruptedSettingsFile = true;
    if (!corruptionWarningShown) {
      console.warn('[SETTINGS] Could not read persisted account settings; safe defaults will be used.');
      corruptionWarningShown = true;
    }
    return {};
  }
}

function get(scope) {
  const key = scopeKey(scope);
  if (!settingsCache.has(key)) {
    const store = readStoreSync();
    settingsCache.set(key, normalizeStoredSettings(store[key]));
  }
  return clone(settingsCache.get(key));
}

function mergeSettings(current, updates) {
  const result = clone(DEFAULTS);
  if (!current || typeof current !== 'object' || Array.isArray(current)) return result;
  for (const section of Object.keys(DEFAULTS)) {
    if (section === 'enabled') {
      if (typeof current.enabled === 'boolean') result.enabled = current.enabled;
      if (typeof updates?.enabled === 'boolean') result.enabled = updates.enabled;
      continue;
    }
    if (current[section] && typeof current[section] === 'object' && !Array.isArray(current[section])) {
      Object.assign(result[section], current[section]);
      if (updates?.[section] && typeof updates[section] === 'object' && !Array.isArray(updates[section])) {
        Object.assign(result[section], updates[section]);
      }
      if (section === 'timing' && current.timing.quietHours && typeof current.timing.quietHours === 'object') {
        result.timing.quietHours = {
          ...DEFAULTS.timing.quietHours,
          ...current.timing.quietHours,
          ...(updates?.timing?.quietHours || {})
        };
      }
      if (section === 'timing' && updates?.timing?.quietHours) {
        result.timing.quietHours = {
          ...DEFAULTS.timing.quietHours,
          ...(current.timing?.quietHours || {}),
          ...updates.timing.quietHours
        };
      }
    }
  }
  return result;
}

function settingError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function validateBoolean(value, name) {
  if (typeof value !== 'boolean') throw settingError(`${name} must be a boolean.`);
}

function validateNumber(value, name, minimum, maximum, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) ||
      value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    throw settingError(`${name} must be ${integer ? 'an integer' : 'a number'} from ${minimum} to ${maximum}.`);
  }
}

function validateTime(value, name) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw settingError(`${name} must use HH:MM 24-hour time.`);
  }
}

function validateTimezone(value) {
  if (typeof value !== 'string' || value.length > 100) throw settingError('Timezone must be a valid IANA timezone.');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
  } catch {
    throw settingError('Timezone must be a valid IANA timezone.');
  }
}

function validateJidList(value, name) {
  if (!Array.isArray(value) || value.length > 100) {
    throw settingError(`${name} must be an array of up to 100 WhatsApp IDs.`);
  }
  const normalized = value.map((jid) => String(jid).trim());
  if (normalized.some((jid) => !/^[A-Za-z0-9._:-]{3,128}@(s\.whatsapp\.net|lid|g\.us)$/.test(jid))) {
    throw settingError(`${name} contains an invalid WhatsApp ID.`);
  }
  return [...new Set(normalized)];
}

function validateUpdates(updates, current) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw settingError('Settings update must be a JSON object.');
  }
  const allowedSections = new Set(Object.keys(DEFAULTS));
  for (const key of Object.keys(updates)) {
    if (!allowedSections.has(key)) throw settingError(`Unknown setting: ${key}.`);
  }
  const result = {};
  if (updates.enabled !== undefined) {
    validateBoolean(updates.enabled, 'enabled');
    result.enabled = updates.enabled;
  }

  const sectionFields = {
    timing: new Set(Object.keys(DEFAULTS.timing)),
    ai: new Set(Object.keys(DEFAULTS.ai)),
    automation: new Set(Object.keys(DEFAULTS.automation)),
    notifications: new Set(Object.keys(DEFAULTS.notifications)),
    privacy: new Set(Object.keys(DEFAULTS.privacy)),
    performance: new Set(Object.keys(DEFAULTS.performance))
  };
  for (const [section, values] of Object.entries(updates)) {
    if (section === 'enabled') continue;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw settingError(`${section} must be an object.`);
    }
    const patch = {};
    for (const [field, value] of Object.entries(values)) {
      if (!sectionFields[section].has(field)) throw settingError(`Unknown ${section} setting: ${field}.`);
      if (section === 'timing' && field === 'quietHours') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw settingError('quietHours must be an object.');
        }
        const quiet = {};
        for (const [quietKey, quietValue] of Object.entries(value)) {
          if (!Object.prototype.hasOwnProperty.call(DEFAULTS.timing.quietHours, quietKey)) {
            throw settingError(`Unknown quiet-hours setting: ${quietKey}.`);
          }
          if (quietKey === 'enabled') validateBoolean(quietValue, 'quietHours.enabled');
          if (quietKey === 'start' || quietKey === 'end') validateTime(quietValue, `quietHours.${quietKey}`);
          if (quietKey === 'timezone') validateTimezone(quietValue);
          quiet[quietKey] = quietValue;
        }
        patch.quietHours = { ...current.timing.quietHours, ...quiet };
        continue;
      }
      if (section === 'timing') {
        const bounds = {
          minimumDelaySeconds: [0, 3600],
          maximumDelaySeconds: [0, 3600],
          typingDurationSeconds: [0, 120],
          followUpDelaySeconds: [0, 600],
          outgoingMessageDelaySeconds: [0, 600]
        };
        if (field === 'randomDelay' || field === 'typingIndicator') validateBoolean(value, field);
        else validateNumber(value, field, bounds[field][0], bounds[field][1]);
      } else if (section === 'ai') {
        const boolFields = [
          'greetingBehavior', 'followUpBehavior', 'askClarifyingQuestions',
          'useApprovedTrainingExamples', 'useConversationMemory'
        ];
        if (boolFields.includes(field)) validateBoolean(value, field);
        else if (field === 'temperature') validateNumber(value, field, 0, 1);
        else if (field === 'contextHistoryMessages') validateNumber(value, field, 0, 40, true);
        else if (field === 'maximumResponseTokens') validateNumber(value, field, 50, 2000, true);
        else {
          const choices = {
            tone: ['friendly', 'professional', 'casual', 'warm', 'formal'],
            style: ['concise', 'balanced', 'detailed'],
            replyLength: ['short', 'medium', 'long']
          };
          if (field === 'language') {
            if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) {
              throw settingError('language must be a non-empty value of at most 40 characters.');
            }
          } else if (!choices[field]?.includes(value)) {
            throw settingError(`Invalid AI setting: ${field}.`);
          }
        }
      } else if (section === 'automation') {
        const boolFields = [
          'autoReplies', 'privateChats', 'groupChats', 'preventOwnerMessages',
          'ignoreStatusBroadcasts', 'ignoreUnsupportedTypes', 'duplicateProtection'
        ];
        const listFields = ['ignoredContacts', 'ignoredGroups', 'allowedContacts', 'allowedGroups'];
        if (boolFields.includes(field)) {
          validateBoolean(value, field);
          if (['preventOwnerMessages', 'ignoreStatusBroadcasts', 'ignoreUnsupportedTypes'].includes(field) && value !== true) {
            throw settingError(`${field} is always enabled for safety.`);
          }
        }
        else if (listFields.includes(field)) patch[field] = validateJidList(value, field);
        else if (field === 'conversationCooldownSeconds') validateNumber(value, field, 0, 86400);
      } else if (section === 'notifications') {
        validateBoolean(value, field);
      } else if (section === 'privacy') {
        validateBoolean(value, field);
      } else if (section === 'performance') {
        if (field === 'automaticDashboardRefresh') validateBoolean(value, field);
        else validateNumber(value, field, 5, 3600, true);
      }
      patch[field] = value;
    }
    result[section] = patch;
  }

  const candidate = mergeSettings(current, result);
  if (candidate.timing.minimumDelaySeconds > candidate.timing.maximumDelaySeconds) {
    throw settingError('Minimum reply delay cannot exceed maximum reply delay.');
  }
  return result;
}

function normalizeStoredSettings(stored) {
  try {
    const validated = validateUpdates(stored || {}, clone(DEFAULTS));
    return mergeSettings(DEFAULTS, validated);
  } catch {
    if (!corruptionWarningShown) {
      console.warn('[SETTINGS] Invalid account settings found; safe defaults will be used.');
      corruptionWarningShown = true;
    }
    return clone(DEFAULTS);
  }
}

async function set(scope, updates) {
  const key = scopeKey(scope);
  const operation = mutationQueue.then(async () => {
    if (corruptedSettingsFile) {
      const error = new Error('Persisted account settings are unreadable; refusing to overwrite the file.');
      error.statusCode = 503;
      throw error;
    }
    const store = readStoreSync();
    const current = normalizeStoredSettings(store[key]);
    const validated = validateUpdates(updates, current);
    const next = mergeSettings(current, validated);
    store[key] = next;
    await fs.ensureDir(path.dirname(FILE));
    const temporary = `${FILE}.${process.pid}.tmp`;
    await fs.writeJson(temporary, store, { spaces: 2 });
    await fs.move(temporary, FILE, { overwrite: true });
    settingsCache.set(key, next);
    return clone(next);
  });
  mutationQueue = operation.catch(() => {});
  return operation;
}

function isQuietHours(settings, now = new Date()) {
  const quiet = settings.timing.quietHours;
  if (!quiet.enabled || quiet.start === quiet.end) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: quiet.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour').value);
  const minute = Number(parts.find((part) => part.type === 'minute').value);
  const currentMinutes = (hour * 60) + minute;
  const [startHour, startMinute] = quiet.start.split(':').map(Number);
  const [endHour, endMinute] = quiet.end.split(':').map(Number);
  const start = (startHour * 60) + startMinute;
  const end = (endHour * 60) + endMinute;
  return start < end
    ? currentMinutes >= start && currentMinutes < end
    : currentMinutes >= start || currentMinutes < end;
}

function chooseReplyDelayMs(settings, random = Math.random) {
  const minimum = settings.timing.minimumDelaySeconds;
  const maximum = settings.timing.maximumDelaySeconds;
  const seconds = settings.timing.randomDelay
    ? minimum + (random() * (maximum - minimum))
    : minimum;
  return Math.round(seconds * 1000);
}

module.exports = {
  DEFAULTS,
  get,
  set,
  scopeKey,
  isQuietHours,
  chooseReplyDelayMs,
  validateUpdates
};
