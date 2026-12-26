'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { OcrError } = require('../src/main/ocr/lens');

/* The registry reaches for the real engine list, so the fallback rules are
 * exercised against stand-ins injected over it. */
const registry = require('../src/main/ocr');

function fakeEngine(id, behaviour) {
  return {
    id,
    label: id,
    description: '',
    needsNetwork: false,
    available: () => true,
    recognize: behaviour,
  };
}

function withEngines(engines, run) {
  const original = registry.ENGINES.splice(0, registry.ENGINES.length, ...engines);
  return Promise.resolve()
    .then(run)
    .finally(() => registry.ENGINES.splice(0, registry.ENGINES.length, ...original));
}

test('the chosen engine answers', async () => {
  await withEngines(
    [fakeEngine('primary', async () => ({ text: 'ok', lines: ['ok'], engine: 'primary' }))],
    async () => {
      const result = await registry.recognize(Buffer.alloc(1), { engineId: 'primary' });
      assert.equal(result.text, 'ok');
    },
  );
});

test('a network failure falls through to the fallback, and says so', async () => {
  await withEngines(
    [
      fakeEngine('primary', async () => {
        throw new OcrError('offline', 'network');
      }),
      fakeEngine('second', async () => ({ text: 'from fallback', lines: ['from fallback'], engine: 'second' })),
    ],
    async () => {
      const result = await registry.recognize(Buffer.alloc(1), {
        engineId: 'primary',
        fallbackEngineId: 'second',
      });
      assert.equal(result.text, 'from fallback');
      assert.equal(result.fellBackFrom, 'primary');
      assert.equal(result.fallbackReason, 'offline');
    },
  );
});

/* Both engines would be looking at the same empty crop, so the second run only
 * adds a delay before the same answer. */
test('"no text in the selection" does NOT spend a fallback', async () => {
  let fallbackRuns = 0;
  await withEngines(
    [
      fakeEngine('primary', async () => {
        throw new OcrError('nothing there', 'no-text');
      }),
      fakeEngine('second', async () => {
        fallbackRuns++;
        return { text: 'x', lines: ['x'], engine: 'second' };
      }),
    ],
    async () => {
      await assert.rejects(
        registry.recognize(Buffer.alloc(1), { engineId: 'primary', fallbackEngineId: 'second' }),
        /nothing there/,
      );
      assert.equal(fallbackRuns, 0);
    },
  );
});

test('when both fail the primary failure is what gets reported', async () => {
  await withEngines(
    [
      fakeEngine('primary', async () => {
        throw new OcrError('lens is down', 'http', '503');
      }),
      fakeEngine('second', async () => {
        throw new OcrError('no language pack', 'engine');
      }),
    ],
    async () => {
      await assert.rejects(
        registry.recognize(Buffer.alloc(1), { engineId: 'primary', fallbackEngineId: 'second' }),
        (error) => {
          assert.equal(error.message, 'lens is down');
          assert.match(error.detail, /no language pack/);
          return true;
        },
      );
    },
  );
});

test('an engine unavailable on this platform is reported, not silently swapped', async () => {
  await withEngines(
    [{ ...fakeEngine('primary', async () => ({})), available: () => false }],
    async () => {
      await assert.rejects(
        registry.recognize(Buffer.alloc(1), { engineId: 'primary' }),
        /not available on this system/,
      );
    },
  );
});

test('listEngines hides what cannot run here', async () => {
  await withEngines(
    [
      fakeEngine('here', async () => ({})),
      { ...fakeEngine('elsewhere', async () => ({})), available: () => false },
    ],
    async () => {
      assert.deepEqual(registry.listEngines().map((engine) => engine.id), ['here']);
    },
  );
});
