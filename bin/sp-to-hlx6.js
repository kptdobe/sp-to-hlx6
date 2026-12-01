#!/usr/bin/env node
import { cli } from '../src/cli.js';

try {
  const report = await cli(process.argv.slice(2));
  const failures = (report?.failures?.length || 0) + (report?.media?.copy?.failures?.length || 0);
  if (failures) {
    console.error(`ERROR: ${failures} failures; see the upload report`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
