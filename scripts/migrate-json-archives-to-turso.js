'use strict';

const path = require('node:path');
const { migrateJsonArchives } = require('../lib/json-archive-migration');

function parseArguments(argv) {
  const options = { mode: 'dry-run' };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--dry-run') {
      options.mode = 'dry-run';
    } else if (argument === '--apply') {
      options.mode = 'apply';
    } else if (argument === '--chunk-size') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value)) throw new Error('--chunk-size requires an integer.');
      options.chunkSize = value;
      index += 1;
    } else if (argument === '--database-dir') {
      const value = argv[index + 1];
      if (!value) throw new Error('--database-dir requires a path.');
      options.databaseDir = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }

  return options;
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    const report = await migrateJsonArchives(options);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.failed || report.skipped || report.unmappedFiles) process.exitCode = 2;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: error.code || 'ARCHIVE_MIGRATION_FAILED'
    })}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { parseArguments };
