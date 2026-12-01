#!/usr/bin/env node
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { applyDevVars, createClient } from '../src/storage.js';
import { createAwsAuth } from '../src/aws-auth.js';
import { prepareMigrations } from '../src/prepare.js';
import { writeJson } from '../src/download.js';

const USAGE = `Usage: prepare [options]

Builds a migration list (read-only): resolves each site's source config and content bus ID, and
checks the destination <target-org>/<name>.

Options:
  -i, --input        sites list (default: data/sites.json)
  -o, --out          migration list (default: data/migration.json)
  -t, --target-org   destination org (default: pfizer-aem)
      --concurrency  parallel sites (default: 16)
  -h, --help`;

const { values } = parseArgs({
  options: {
    input: { type: 'string', short: 'i', default: 'data/sites.json' },
    out: { type: 'string', short: 'o', default: 'data/migration.json' },
    'target-org': { type: 'string', short: 't', default: 'pfizer-aem' },
    concurrency: { type: 'string', default: '16' },
    help: { type: 'boolean', short: 'h' },
  },
});

try {
  if (values.help) {
    console.log(USAGE);
  } else {
    try {
      applyDevVars(await fs.readFile('.dev.vars', 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const { sites } = JSON.parse(await fs.readFile(values.input, 'utf8'));
    if (!Array.isArray(sites)) throw new Error(`${values.input} has no "sites" array`);
    const client = createClient({ credentials: createAwsAuth().credentials });
    let previous;
    try {
      previous = JSON.parse(await fs.readFile(values.out, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const result = await prepareMigrations({
      client, sites, targetOrg: values['target-org'], previous, concurrency: Number(values.concurrency),
    });
    await writeJson(values.out, result);
    console.log(`${values.out}: ${result.total} sites ${JSON.stringify(result.byStatus)}`);
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
