import test from 'node:test';
import assert from 'node:assert/strict';
import IntervalTriggerManager from '../IntervalTriggerManager.js';

function setup(t) {
  const originalNow = Date.now;
  const originalSession = globalThis.Session;
  const originalPropertiesService = globalThis.PropertiesService;
  const originalLockService = globalThis.LockService;
  const originalConsoleError = console.error;
  let now = 1_000_000;
  let lockHeld = false;
  let lockAttempts = 0;
  const values = new Map();
  const errors = [];

  Date.now = () => now;
  console.error = (...args) => errors.push(args);
  globalThis.Session = { getScriptTimeZone: () => 'UTC' };
  globalThis.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: key => values.get(key) ?? null,
      setProperty: (key, value) => values.set(key, value),
      deleteProperty: key => values.delete(key),
      getKeys: () => [...values.keys()],
    }),
  };
  globalThis.LockService = {
    getScriptLock: () => ({
      tryLock: () => {
        lockAttempts++;
        if (lockHeld) return false;
        lockHeld = true;
        return true;
      },
      releaseLock: () => {
        assert.equal(lockHeld, true);
        lockHeld = false;
      },
    }),
  };

  t.after(() => {
    Date.now = originalNow;
    globalThis.Session = originalSession;
    globalThis.PropertiesService = originalPropertiesService;
    globalThis.LockService = originalLockService;
    console.error = originalConsoleError;
  });

  return {
    manager: new IntervalTriggerManager(),
    values,
    errors,
    setNow: value => { now = value; },
    lockAttempts: () => lockAttempts,
    lockHeld: () => lockHeld,
  };
}

test('save and get preserve JSON types and expire the complete value', t => {
  const { manager, setNow } = setup(t);
  const shared = { id: 1 };
  const cases = [
    0,
    -12.5,
    '',
    '42',
    '[1, 2]',
    [],
    [1, 'two', null, false, { nested: [true, 3] }],
    {},
    { active: true, optional: null, ids: [1, 2] },
    { kind: 'list', value: [{ item: { id: 1 }, expiresAt: 0 }], expiresAt: null },
    { left: shared, right: shared },
    Object.assign(Object.create(null), { id: 1 }),
  ];

  assert.equal(manager.get('missing'), null);
  cases.forEach((value, index) => {
    manager.save(`value-${index}`, value, 2);
    assert.deepEqual(manager.get(`value-${index}`), JSON.parse(JSON.stringify(value)));
  });

  setNow(1_002_000);
  cases.forEach((_, index) => assert.equal(manager.get(`value-${index}`), null));
});

test('saved objects are snapshots and reads do not share mutable state', t => {
  const { manager } = setup(t);
  const value = { items: [{ id: 1 }] };
  manager.save('snapshot', value);
  value.items[0].id = 2;

  const read = manager.get('snapshot');
  assert.deepEqual(read, { items: [{ id: 1 }] });
  read.items.push({ id: 3 });
  assert.deepEqual(manager.get('snapshot'), { items: [{ id: 1 }] });
});

test('save replaces lists and expired values can become lists', t => {
  const { manager, setNow } = setup(t);
  manager.save('status', 'ready', 2);
  assert.equal(manager.get('status'), 'ready');
  setNow(1_002_000);
  assert.equal(manager.get('status'), null);

  manager.append('status', { id: 1 });
  assert.deepEqual(manager.get('status'), [{ id: 1 }]);
  manager.save('status', 'replaced');
  assert.equal(manager.get('status'), 'replaced');
  assert.throws(() => manager.append('status', { id: 2 }), /does not contain a list/);
});

test('append rejects every active saved type, including arrays with list-shaped data', t => {
  const { manager, values, setNow } = setup(t);
  const savedValues = [42, '42', { id: 1 }, [{ item: { id: 1 }, expiresAt: 0 }]];

  for (const value of savedValues) {
    manager.save('saved', value);
    const before = values.get('IntervalTriggerManager:data:saved');
    assert.throws(() => manager.append('saved', { id: 2 }), /does not contain a list/);
    assert.deepEqual(manager.get('saved'), value);
    assert.equal(values.get('IntervalTriggerManager:data:saved'), before);
  }

  manager.append('events', { id: 1 });
  manager.save('events', [1, 2], 1);
  assert.deepEqual(manager.get('events'), [1, 2]);
  setNow(1_001_000);
  manager.append('events', { id: 2 });
  assert.deepEqual(manager.get('events'), [{ id: 2 }]);
});

test('append creates a list and get filters individual expiration', t => {
  const { manager, values, setNow } = setup(t);
  manager.append('events', { id: 1, expiresAt: 'user data' }, 2);
  manager.append('events', { id: 2 });
  assert.deepEqual(manager.get('events'), [
    { id: 1, expiresAt: 'user data' },
    { id: 2 },
  ]);

  setNow(1_002_000);
  assert.deepEqual(manager.get('events'), [{ id: 2 }]);
  manager.append('events', { id: 3 }, 1);
  const stored = JSON.parse(values.get('IntervalTriggerManager:data:events'));
  assert.equal(stored.value.length, 2);
  setNow(1_003_000);
  assert.deepEqual(manager.get('events'), [{ id: 2 }]);

  manager.append('short', { id: 4 }, 1);
  setNow(1_004_000);
  assert.deepEqual(manager.get('short'), []);
});

test('save and append reject invalid data without overwriting stored values', t => {
  const { manager, values } = setup(t);
  manager.append('events', { id: 1 });
  const before = values.get('IntervalTriggerManager:data:events');

  assert.throws(() => manager.append('events', [], 1), TypeError);
  assert.throws(() => manager.append('events', new Date(), 1), TypeError);
  assert.throws(() => manager.append('events', { id: 2 }, -1), RangeError);
  assert.throws(() => manager.append('events', { id: 2 }, '5'), RangeError);
  assert.throws(() => manager.append('events', { id: 2 }, Number.MAX_VALUE), RangeError);
  assert.throws(() => manager.save('events', 'bad', Number.MAX_VALUE), RangeError);
  assert.equal(values.get('IntervalTriggerManager:data:events'), before);

  values.set('IntervalTriggerManager:data:broken', '{');
  assert.equal(manager.get('broken'), null);
  assert.throws(() => manager.append('broken', { id: 1 }), /malformed/);
});

test('unsupported JSON data is rejected before it can be lost or converted', t => {
  const { manager, values } = setup(t);
  manager.append('events', { id: 1 });
  const before = values.get('IntervalTriggerManager:data:events');
  const unsupported = [
    undefined, () => {}, Symbol('id'), 1n, NaN, Infinity, -Infinity,
    new Date(), new Map(), new Set(), new (class Custom {})(),
  ];

  for (const value of [null, true, false, ...unsupported]) {
    assert.throws(() => manager.save('events', value), TypeError);
    assert.throws(() => manager.append('events', value), TypeError);
  }
  for (const value of unsupported) {
    assert.throws(() => manager.save('events', { nested: [value] }), TypeError);
    assert.throws(() => manager.append('events', { nested: [value] }), TypeError);
  }

  const circularObject = {};
  circularObject.self = circularObject;
  const circularArray = [];
  circularArray.push(circularArray);
  const arrayWithExtraProperty = Object.assign([1], { extra: 2 });
  const symbolProperty = { [Symbol('id')]: 1 };
  const accessor = { get id() { assert.fail('validation invoked a getter'); } };
  const hiddenProperty = Object.defineProperty({}, 'id', { value: 1 });
  for (const value of [
    circularObject, circularArray, new Array(2), arrayWithExtraProperty,
    symbolProperty, accessor, hiddenProperty,
  ]) {
    assert.throws(() => manager.save('events', value), TypeError);
    assert.throws(() => manager.append('events', { nested: value }), TypeError);
  }

  assert.equal(values.get('IntervalTriggerManager:data:events'), before);
  assert.deepEqual(manager.get('events'), [{ id: 1 }]);
});

test('get and append share strict envelope validation without changing malformed records', t => {
  const { manager, values, lockHeld } = setup(t);
  const malformed = [
    '{', 'null', '[]', '{}',
    JSON.stringify({ value: 'missing kind', expiresAt: null }),
    JSON.stringify({ kind: 'unknown', value: 'bad', expiresAt: null }),
    JSON.stringify({ kind: 'value', value: 'missing expiration' }),
    JSON.stringify({ kind: 'value', value: null, expiresAt: null }),
    JSON.stringify({ kind: 'value', value: true, expiresAt: null }),
    JSON.stringify({ kind: 'value', value: 1, expiresAt: 'later' }),
    '{"kind":"value","value":{"number":1e400},"expiresAt":null}',
    JSON.stringify({ kind: 'list', value: {}, expiresAt: null }),
    JSON.stringify({ kind: 'list', value: [], expiresAt: 1_001_000 }),
    JSON.stringify({ kind: 'list', value: [{ item: [], expiresAt: null }], expiresAt: null }),
    JSON.stringify({ kind: 'list', value: [{ item: {} }], expiresAt: null }),
    JSON.stringify({ kind: 'list', value: [{ item: {}, expiresAt: 'later' }], expiresAt: null }),
  ];

  for (const raw of malformed) {
    values.set('IntervalTriggerManager:data:broken', raw);
    assert.equal(manager.get('broken'), null);
    assert.throws(() => manager.append('broken', { id: 1 }), /malformed/);
    assert.equal(values.get('IntervalTriggerManager:data:broken'), raw);
    assert.equal(lockHeld(), false);
  }
});

test('callbacks reuse the dispatcher lock for save and append', t => {
  const { manager, lockAttempts, lockHeld, errors } = setup(t);
  manager.triggers({
    bot: {
      minutes: null,
      hours: null,
      days: null,
      minLockSeconds: 1,
      callback: () => {
        manager.append('events', { id: 1 });
        manager.save('status', 'ready');
      },
    },
  });

  assert.deepEqual(errors, []);
  assert.equal(lockAttempts(), 1);
  assert.equal(lockHeld(), false);
  assert.deepEqual(manager.get('events'), [{ id: 1 }]);
  assert.equal(manager.get('status'), 'ready');
});

test('bad input and a failed bot are logged without stopping later bots', t => {
  const { manager, errors } = setup(t);
  let ran = false;

  manager.triggers(null);
  manager.triggers({
    invalid: {
      minutes: null,
      hours: null,
      days: null,
      extraField: true,
      callback: () => assert.fail('invalid bot ran'),
    },
    failed: {
      minutes: null,
      hours: null,
      days: null,
      callback: () => { throw new Error('callback failed'); },
    },
    healthy: {
      minutes: null,
      hours: null,
      days: null,
      callback: () => { ran = true; },
    },
  });

  assert.equal(ran, true);
  assert.equal(errors.length, 3);
  assert.match(errors[0][0], /"bots" must be an object/);
  assert.match(errors[1][0], /invalid/);
  assert.match(errors[1][1].message, /Unknown bot configuration field/);
  assert.match(errors[2][0], /failed/);
  assert.match(errors[2][1].message, /callback failed/);
});
