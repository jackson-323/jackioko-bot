'use strict';

const { getClient, safeDatabaseError } = require('./turso');

const migrations = [
  require('../database/migrations/001_initial_schema'),
  require('../database/migrations/002_nullable_message_timestamps')
].sort((left, right) => left.version - right.version);

async function runMigrations(client = getClient()) {
  try {
    await client.execute('PRAGMA foreign_keys = ON');
    await client.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);

    const appliedResult = await client.execute(
      'SELECT version FROM schema_migrations'
    );
    const appliedVersions = new Set(
      appliedResult.rows.map((row) => Number(row.version))
    );
    const appliedNow = [];

    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;

      const transaction = await client.transaction('write');
      try {
        for (const statement of migration.statements) {
          await transaction.execute(statement);
        }
        await transaction.execute({
          sql: 'INSERT INTO schema_migrations (version, name) VALUES (?, ?)',
          args: [migration.version, migration.name]
        });
        await transaction.commit();
        appliedNow.push(migration.version);
      } catch (error) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'Migration failed and its transaction could not be rolled back.'
          );
        }
        throw error;
      }
    }

    return { applied: appliedNow, currentVersion: migrations.at(-1)?.version || 0 };
  } catch (error) {
    if (error.code === 'TURSO_CONFIGURATION_ERROR') throw error;
    throw safeDatabaseError('Turso schema migration failed', error);
  }
}

module.exports = { runMigrations };
