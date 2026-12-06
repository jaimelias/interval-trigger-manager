// Shared by manager instances within one Apps Script execution.
const intervalTriggerManagerState = { ownsScriptLock: false, dispatching: false };

/**
 * Dispatches bots sequentially from one manually configured Apps Script trigger.
 * Requires the V8 runtime and a UTC project time zone.
 */
export default class IntervalTriggerManager {
  /** Initializes the UTC-only manager and its script-scoped property store. */
  constructor() {
    const scriptTimeZone = Session.getScriptTimeZone();
    if (scriptTimeZone !== 'UTC' && scriptTimeZone !== 'Etc/UTC') {
      throw new Error(
        `IntervalTriggerManager: the project time zone must be UTC; received "${scriptTimeZone}". ` +
        'Open Project Settings, enable "Show appsscript.json manifest file in editor", ' +
        'then open appsscript.json, set "timeZone": "UTC", and save the project.'
      );
    }

    this._dataPrefix = 'IntervalTriggerManager:data:';
    this._lockPrefix = 'IntervalTriggerManager:lock:';
    this.properties = PropertiesService.getScriptProperties();
  }

  /**
   * Runs matching bots whose cooldown has expired. Object keys are stable bot IDs.
   * Schedule fields are required; null is unrestricted and an empty array never matches.
   * Cooldowns start before callbacks and remain in place if callbacks fail.
   * Returned callback promises are awaited while the script lock remains held.
   * Nested dispatches and malformed cooldowns are logged and skipped.
   *
   * @param {Object<string, {
   *   minutes: number[]|null,
   *   hours: number[]|null,
   *   days: number[]|null,
   *   callback: (manager: IntervalTriggerManager) => (void|Promise<void>),
   *   minLockSeconds: (number|undefined)
   * }>} bots Schedule fields use UTC; days use Sunday = 0; minLockSeconds defaults to 300.
   * @return {Promise<void>}
   */
  async triggers(bots) {
    if (bots === null || typeof bots !== 'object' || Array.isArray(bots)) {
      console.error('IntervalTriggerManager: "bots" must be an object mapping bot IDs to configurations.');
      return;
    }

    if (intervalTriggerManagerState.ownsScriptLock) {
      console.error('IntervalTriggerManager: cannot start a nested dispatch while a manager holds the script lock.');
      return;
    }

    const globalLock = LockService.getScriptLock();
    if (!globalLock.tryLock(2000)) return;
    intervalTriggerManagerState.ownsScriptLock = true;
    intervalTriggerManagerState.dispatching = true;

    try {

      for (const [key, config] of Object.entries(bots)) {
        try {
          if (config === null || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error('Bot configuration must be an object.');
          }

          for (const field of Object.keys(config)) {
            if (!['minutes', 'hours', 'days', 'callback', 'minLockSeconds'].includes(field)) {
              throw new Error(`Unknown bot configuration field: "${field}".`);
            }
          }

          const { minutes, hours, days, callback, minLockSeconds = 300 } = config;

          for (const [field, values, maximum] of [
            ['minutes', minutes, 59],
            ['hours', hours, 23],
            ['days', days, 6],
          ]) {
            if (values !== null && (
              !Array.isArray(values) ||
              !values.every(value => Number.isInteger(value) && value >= 0 && value <= maximum)
            )) {
              throw new Error(`"${field}" must be null or an array of integers between 0 and ${maximum}.`);
            }
          }

          if (typeof callback !== 'function') {
            throw new Error('"callback" must be a function.');
          }
          if (!Number.isSafeInteger(minLockSeconds) || minLockSeconds <= 0) {
            throw new RangeError('"minLockSeconds" must be a positive safe integer.');
          }

          // Check each bot against the current time, since earlier callbacks may be slow.
          if (minutes !== null || hours !== null || days !== null) {
            const [minute, hour, javaDay] = Utilities.formatDate(
              new Date(), 'UTC', 'mm,HH,u'
            ).split(',').map(Number);
            const day = javaDay === 7 ? 0 : javaDay;

            if (
              (minutes !== null && !minutes.includes(minute)) ||
              (hours !== null && !hours.includes(hour)) ||
              (days !== null && !days.includes(day))
            ) continue;
          }

          // Access persistent state only after the schedule matches.
          const lockKey = this._lockPrefix + key;
          const rawExpiresAt = this.properties.getProperty(lockKey);
          const expiresAt = rawExpiresAt === null ? 0 : Number(rawExpiresAt);
          if (rawExpiresAt !== null && (
            !Number.isSafeInteger(expiresAt) || expiresAt < 0 || rawExpiresAt !== String(expiresAt)
          )) {
            throw new TypeError('Stored cooldown is malformed; repair it before retrying this bot.');
          }

          const nowMs = Date.now();
          const nextExpiresAt = nowMs + minLockSeconds * 1000;
          if (!Number.isSafeInteger(nextExpiresAt)) {
            throw new RangeError('"minLockSeconds" produces an unsafe cooldown timestamp.');
          }
          if (nowMs < expiresAt) continue;

          // Reserve first. A failed callback may already have submitted an order.
          this.properties.setProperty(lockKey, String(nextExpiresAt));

          await callback(this);
        } catch (error) {
          console.error(`IntervalTriggerManager: bot "${key}" failed:`, error);
        }
      }
    } finally {
      intervalTriggerManagerState.dispatching = false;
      intervalTriggerManagerState.ownsScriptLock = false;
      globalLock.releaseLock();
    }
  }

  /**
   * Development utility: deletes only this manager's cooldown properties.
   * Cannot run during a dispatch, including through another manager instance.
   * @return {number} The number of deleted locks.
   */
  clearLocks() {
    if (intervalTriggerManagerState.dispatching) {
      throw new Error('IntervalTriggerManager: cannot clear locks during a dispatch.');
    }

    return this._withScriptLock('clearLocks', () => {
      let deletedCount = 0;

      for (const key of this.properties.getKeys()) {
        if (key.startsWith(this._lockPrefix)) {
          this.properties.deleteProperty(key);
          deletedCount++;
        }
      }

      return deletedCount;
    });
  }

  /**
   * Saves a number, string, array or plain object, replacing any previous value or list.
   * The entire value shares one expiration and must contain only JSON-compatible data.
   * Rejects an oversized serialized envelope before changing the stored value.
   * @param {string} key
   * @param {number|string|Array|Object} value
   * @param {number} [expirationInSeconds] - omit or pass 0 for no expiration
   */
  save(key, value, expirationInSeconds = 0) {
    this._assertKey('save', key);
    if (!this._isSupportedValue(value)) {
      throw new TypeError('save(): "value" must be a finite number, string, array or plain object containing only JSON-compatible data.');
    }

    this._withScriptLock('save', () => {
      const expiresAt = this._expirationAt('save', expirationInSeconds);
      this._writeDataEnvelope(
        'save',
        this._dataPrefix + key,
        { kind: 'value', value, expiresAt }
      );
    });
  }

  /**
   * Returns a saved value in its original JSON type, or the unexpired objects in a list.
   * Returns null for missing, expired or malformed data.
   * @param {string} key
   * @return {number|string|Array|Object|null}
   */
  get(key) {
    this._assertKey('get', key);

    const storageKey = this._dataPrefix + key;
    const raw = this.properties.getProperty(storageKey);
    if (raw === null) return null;

    const envelope = this._parseEnvelope(raw);
    if (envelope === null) return null;
    const now = Date.now();
    if (envelope.expiresAt !== null && now >= envelope.expiresAt) return null;
    if (envelope.kind === 'value') return envelope.value;

    return envelope.value
      .filter(entry => entry.expiresAt === null || now < entry.expiresAt)
      .map(entry => entry.item);
  }

  /**
   * Appends a plain object to a list, creating the list when the key is missing or expired.
   * Each item has its own expiration. Appending to an active saved value is an error.
   * Rejects an oversized serialized envelope before changing the stored list.
   * @param {string} key
   * @param {Object} item - plain object containing only JSON-compatible data
   * @param {number} [expirationInSeconds] - omit or pass 0 for no expiration
   * @return {boolean}
   */
  append(key, item, expirationInSeconds = 0) {
    this._assertKey('append', key);
    if (!this._isPlainObject(item) || !this._isJsonValue(item)) {
      throw new TypeError('append(): "item" must be a plain object containing only JSON-compatible data.');
    }

    return this._withScriptLock('append', () => {
      const now = Date.now();
      const expiresAt = this._expirationAt('append', expirationInSeconds, now);
      const storageKey = this._dataPrefix + key;
      const raw = this.properties.getProperty(storageKey);
      let entries = [];

      if (raw !== null) {
        const envelope = this._parseEnvelope(raw);
        if (envelope === null) {
          throw new TypeError('append(): stored value is malformed.');
        }
        if (envelope.expiresAt === null || now < envelope.expiresAt) {
          if (envelope.kind !== 'list') {
            throw new TypeError('append(): key does not contain a list.');
          }
          entries = envelope.value;
        }
      }

      entries = entries.filter(entry => entry.expiresAt === null || now < entry.expiresAt);
      entries.push({ item, expiresAt });

      this._writeDataEnvelope('append', storageKey, { kind: 'list', value: entries, expiresAt: null });
      return true;
    });
  }

  /**
   * Explicitly deletes expired saved values and compacts expired list items.
   * Keeps empty list envelopes, malformed data, unrelated keys and all cooldowns.
   * @return {{deletedValues: number, removedListItems: number}}
   */
  purgeExpired() {
    return this._withScriptLock('purgeExpired', () => {
      const now = Date.now();
      let deletedValues = 0;
      let removedListItems = 0;

      for (const storageKey of this.properties.getKeys()) {
        if (!storageKey.startsWith(this._dataPrefix)) continue;

        const raw = this.properties.getProperty(storageKey);
        if (raw === null) continue;
        const envelope = this._parseEnvelope(raw);
        if (envelope === null) continue;

        if (envelope.kind === 'value') {
          if (envelope.expiresAt !== null && now >= envelope.expiresAt) {
            this.properties.deleteProperty(storageKey);
            deletedValues++;
          }
          continue;
        }

        const entries = envelope.value.filter(entry => entry.expiresAt === null || now < entry.expiresAt);
        if (entries.length === envelope.value.length) continue;

        this._writeDataEnvelope('purgeExpired', storageKey, { ...envelope, value: entries });
        removedListItems += envelope.value.length - entries.length;
      }

      return { deletedValues, removedListItems };
    });
  }

  /** Writes a data envelope only when its complete UTF-8 JSON fits one property. */
  _writeDataEnvelope(method, storageKey, envelope) {
    const serialized = JSON.stringify(envelope);
    const byteLength = Utilities.newBlob(serialized).getBytes().length;
    if (byteLength > 9 * 1024) {
      throw new RangeError(`${method}(): serialized data exceeds the 9 KB property value limit.`);
    }
    this.properties.setProperty(storageKey, serialized);
  }

  /** Converts a nonnegative data lifetime to an absolute expiration or null. */
  _expirationAt(method, expirationInSeconds, now = Date.now()) {
    if (!Number.isFinite(expirationInSeconds) || expirationInSeconds < 0) {
      throw new RangeError(`${method}(): "expirationInSeconds" must be a number >= 0.`);
    }
    if (expirationInSeconds === 0) return null;

    const expiresAt = now + expirationInSeconds * 1000;
    if (!Number.isFinite(expiresAt)) {
      throw new RangeError(`${method}(): "expirationInSeconds" is too large.`);
    }
    return expiresAt;
  }

  _parseEnvelope(raw) {
    try {
      const envelope = JSON.parse(raw);
      if (!this._isPlainObject(envelope)) return null;

      const { kind, value, expiresAt } = envelope;
      if (expiresAt !== null && !Number.isFinite(expiresAt)) return null;
      if (kind === 'value' && this._isSupportedValue(value)) return envelope;
      if (kind === 'list' && expiresAt === null && Array.isArray(value) &&
          value.every(entry => this._isPlainObject(entry) &&
            this._isPlainObject(entry.item) && this._isJsonValue(entry.item) &&
            (entry.expiresAt === null || Number.isFinite(entry.expiresAt)))) {
        return envelope;
      }
    } catch {
      return null;
    }
    return null;
  }

  _isSupportedValue(value) {
    return (typeof value === 'number' || typeof value === 'string' ||
      Array.isArray(value) || this._isPlainObject(value)) && this._isJsonValue(value);
  }

  _isPlainObject(value) {
    if (value === null || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  _isJsonValue(value, ancestors = new Set()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);

    const isArray = Array.isArray(value);
    if (isArray ? Object.getPrototypeOf(value) !== Array.prototype : !this._isPlainObject(value)) {
      return false;
    }
    if (ancestors.has(value)) return false;

    const keys = Reflect.ownKeys(value);
    // JSON would silently discard extra array properties or turn holes into null.
    if (isArray && (keys.length !== value.length + 1 ||
        !keys.slice(0, value.length).every((key, index) => key === String(index)))) {
      return false;
    }

    ancestors.add(value);
    const valid = keys.every(key => {
      if (isArray && key === 'length') return true;
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor.enumerable && Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
        this._isJsonValue(descriptor.value, ancestors);
    });
    ancestors.delete(value);
    return valid;
  }

  /** Runs a synchronous storage action, borrowing an enclosing manager lock. */
  _withScriptLock(method, action) {
    if (intervalTriggerManagerState.ownsScriptLock) return action();

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(2000)) {
      throw new Error(`${method}(): could not acquire the script lock.`);
    }
    intervalTriggerManagerState.ownsScriptLock = true;
    try {
      return action();
    } finally {
      intervalTriggerManagerState.ownsScriptLock = false;
      lock.releaseLock();
    }
  }


  _assertKey(method, key) {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new TypeError(`${method}(): "key" must be a non-empty string.`);
    }
  }
}
