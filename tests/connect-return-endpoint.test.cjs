const test = require('node:test');
const assert = require('node:assert/strict');
const { pickerSaveEndpoint } = require('../apps/frontend/src/components/launches/connect.return.endpoint.ts');

const PUBLIC = '/integrations/public/provider/between-1/connect';
const SIGNED_IN = '/integrations/provider/between-1/connect';
const endpoint = (logged, startedElsewhere) => pickerSaveEndpoint({ integrationId: 'between-1', logged, startedElsewhere });

test('a connect started from Marketing saves to the workspace that started it, even in a browser signed in here', () => {
  assert.equal(endpoint(true, true), PUBLIC);
  assert.equal(endpoint(false, true), PUBLIC);
});

test('connects started in the engine keep their original routes', () => {
  assert.equal(endpoint(true, false), SIGNED_IN);
  assert.equal(endpoint(false, false), PUBLIC);
});
