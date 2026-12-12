'use strict';

const { createClient } = require('@libsql/client');

const SUPPORTED_URL_PREFIXES = ['libsql://', 'https://', 'file:'];
const TEMPORARY_ERROR_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_IOERR',
  'SQLITE_PROTOCOL',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT'
]);

class TursoConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TursoConfigurationError';
    this.code = 'TURSO_CONFIGURATION_ERROR';
  }
}

function isTemporaryDatabaseError(cause) {
  let current = cause;
  for (let depth = 0; current && depth < 3; depth += 1) {
    const code = String(current.code || '').toUpperCase();
    const status = Number(current.status || current.statusCode);
    if (
      TEMPORARY_ERROR_CODES.has(code) ||
      [429, 502, 503, 504].includes(status) ||
      current.name === 'TimeoutError' ||
      current.name === 'AbortError'
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

function safeDatabaseError(context, cause) {
  const error = new Error(`${context}: Turso database operation failed.`, { cause });
  error.name = 'TursoDatabaseError';
  error.code = 'TURSO_DATABASE_ERROR';
  error.retryable = isTemporaryDatabaseError(cause);
  return error;
}

function createTursoDatabase({ env = process.env, clientFactory = createClient } = {}) {
  let client = null;

  function getClient() {
    if (client) return client;

    const url = String(env.TURSO_DATABASE_URL || '').trim();
    const authToken = String(env.TURSO_AUTH_TOKEN || '').trim();

    if (!url) {
      throw new TursoConfigurationError('TURSO_DATABASE_URL is required.');
    }

    if (!SUPPORTED_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) {
      throw new TursoConfigurationError(
        'TURSO_DATABASE_URL must use libsql://, https://, or file:.'
      );
    }

    if (!url.startsWith('file:') && !authToken) {
      throw new TursoConfigurationError('TURSO_AUTH_TOKEN is required for remote databases.');
    }

    try {
      client = clientFactory({
        url,
        ...(authToken ? { authToken } : {})
      });
      return client;
    } catch (error) {
      throw safeDatabaseError('Unable to create Turso client', error);
    }
  }

  async function checkHealth() {
    try {
      const result = await getClient().execute('SELECT 1 AS ok');
      if (Number(result.rows[0]?.ok) !== 1) {
        throw new Error('Unexpected health-check result.');
      }
      return { ok: true, checkedAt: new Date().toISOString() };
    } catch (error) {
      if (error instanceof TursoConfigurationError) throw error;
      throw safeDatabaseError('Turso health check failed', error);
    }
  }

  async function close() {
    if (!client) return;
    const closingClient = client;
    client = null;
    try {
      await closingClient.close();
    } catch (error) {
      throw safeDatabaseError('Unable to close Turso client', error);
    }
  }

  return { getClient, checkHealth, close };
}

const database = createTursoDatabase();

module.exports = {
  createTursoDatabase,
  getClient: database.getClient,
  checkHealth: database.checkHealth,
  close: database.close,
  safeDatabaseError,
  isTemporaryDatabaseError,
  TursoConfigurationError
};
