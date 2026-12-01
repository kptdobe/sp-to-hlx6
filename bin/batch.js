#!/usr/bin/env node
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { runBatch } from '../src/batch.js';

const USAGE = `Usage: batch [options]

Migrates every "ready" (and "exists") site of migration.json. Resumable: state is kept in the state
file; migrated sites are skipped, failed ones retried (with --overwrite).

Options:
  -i, --input        migration list (default: data/migration.json)
      --state        state file (default: data/batch-state.json)
      --csv          results CSV (default: data/migration-results.csv)
      --logs         per-site logs directory (default: data/logs)
      --only         only this site name (repeatable)
      --limit        run at most N sites
      --no-retry     do not retry failed sites
      --concurrency  sites in parallel (default: 4)
  -h, --help`;

const { values } = parseArgs({
  options: {
    input: { type: 'string', short: 'i', default: 'data/migration.json' },
    state: { type: 'string', default: 'data/batch-state.json' },
    csv: { type: 'string', default: 'data/migration-results.csv' },
    logs: { type: 'string', default: 'data/logs' },
    only: { type: 'string', multiple: true },
    limit: { type: 'string' },
    'no-retry': { type: 'boolean' },
    concurrency: { type: 'string', default: '4' },
    help: { type: 'boolean', short: 'h' },
  },
});

try {
  if (values.help) {
    console.log(USAGE);
  } else {
    const migration = JSON.parse(await fs.readFile(values.input, 'utf8'));
    const summary = await runBatch({
      migration,
      statePath: values.state,
      csvPath: values.csv,
      logDir: values.logs,
      only: values.only,
      limit: values.limit ? Number(values.limit) : undefined,
      retryFailed: !values['no-retry'],
      concurrency: Number(values.concurrency),
    });
    if (summary.failed) process.exitCode = 1;
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
