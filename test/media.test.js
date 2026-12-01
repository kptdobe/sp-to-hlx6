import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyMedia } from '../src/media.js';
import { createScope } from '../src/scope.js';

const SRC = 'a'.repeat(59);
const DST = 'b'.repeat(59);
const scope = createScope({
  org: 'org', site: 'site', sourceContentBusId: SRC, targetContentBusId: DST,
});

describe('copyMedia', () => {
  it('copies media server-side from the source to the target content bus folder', async () => {
    const inputs = [];
    const client = { send: async (command) => { inputs.push(command.input); return {}; } };
    const result = await copyMedia({
      client, scope, names: ['media_1abc.png'], log: () => {},
    });
    assert.deepEqual(inputs, [{
      MetadataDirective: 'COPY', Bucket: 'helix-media-bus', Key: `${DST}/1abc`, CopySource: `helix-media-bus/${SRC}/1abc`,
    }]);
    assert.deepEqual(result, { copied: ['media_1abc.png'], failures: [] });
  });
});
