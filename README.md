# IntervalTriggerManager

A lightweight, centralized scheduler for **Google Apps Script (GAS)** using the V8 runtime. Run multiple scheduled bots from a single time-driven trigger, with UTC-based scheduling, persistent per-bot cooldowns, serialized callback execution, and JSON-compatible persistent storage.

## Features

- One manually configured time-driven trigger for all bots.
- Minute, hour, and weekday filters evaluated in UTC.
- Persistent cooldowns identified by stable bot IDs.
- Script-wide locking to prevent overlapping dispatches.
- Sequential execution of synchronous and asynchronous callbacks.
- Per-bot error isolation, with cooldowns retained after callback failures.
- Persistent values and lists with optional expiration.
- Explicit cleanup of expired data and a development utility for resetting cooldowns.

## Build and setup

1. Install the project's dependencies and generate the production bundle:

   ```bash
   npm install
   npm run build
   ```

2. Deploy the generated `dist/IntervalTriggerManager.min.js` to your Google Apps Script project.
3. Enable the V8 runtime and set the project time zone to `UTC` (or `Etc/UTC`). In the Apps Script editor, enable **Show "appsscript.json" manifest file in editor** under Project Settings and ensure the manifest includes:

   ```json
   {
     "timeZone": "UTC",
     "runtimeVersion": "V8"
   }
   ```

   Merge these settings into the existing manifest rather than replacing it.
4. Define a project-level trigger handler, such as `oneMinuteTrigger`, and its callbacks.
5. In the Apps Script editor, open **Triggers → Add Trigger**, select `oneMinuteTrigger`, choose **Time-driven → Minutes timer → Every minute**, and authorize the required permissions.

The source uses ES modules and is processed by webpack. Edit the source, not `dist/IntervalTriggerManager.min.js`. The bundle depends on native GAS services and is not a standalone browser or Node.js scheduler.

## Usage

The `triggers()` method receives an object whose keys are stable bot IDs and whose values are bot configurations.

```javascript
const manager = new IntervalTriggerManager();

await manager.triggers({
  mainBot: {
    minutes: null,
    hours: null,
    days: null,
    minLockSeconds: 300,
    callback: async manager => {
      // Execute bot logic.
    }
  }
});
```

Use this snippet inside an async function. The example allows the bot to run at any time, subject to its five-minute cooldown.

### Bot configuration

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `minutes` | `number[]` or `null` | Yes | UTC minutes, from 0 to 59. |
| `hours` | `number[]` or `null` | Yes | UTC hours, from 0 to 23. |
| `days` | `number[]` or `null` | Yes | UTC weekdays, from 0 (Sunday) to 6 (Saturday). |
| `callback` | `Function` | Yes | Receives the manager; may return `void` or `Promise<void>`. |
| `minLockSeconds` | `number` | No | Positive safe integer in seconds; defaults to 300. |

All schedule fields must be present. `null` means unrestricted, `[]` never matches, and all restrictions are combined with logical AND. Additional configuration properties are not allowed.

## Example: New York market session handlers

The following example integrates `IntervalTriggerManager` with `BinanceStocks.getNyMarketSession()` to execute six trading-session handlers around the pre-market, regular market, and post-market boundaries.

### Prerequisites

- `IntervalTriggerManager` is available in the GAS project.
- `BinanceStocks.getNyMarketSession()` is available through your existing market-session library. This is a separate dependency used by this example, not part of the scheduler API.
- All six named callbacks are defined in the project. Their trading logic is application-specific.

### One-minute trigger

```javascript
/**
 * Dispatches NY market session handlers within their execution windows.
 * Session schedules are UTC-based and DST-aware.
 */
const oneMinuteTrigger = async () => {
  const { getNyMarketSession } = BinanceStocks;

  const marketSession = getNyMarketSession();

  const { market, preMarket, regularMarket, postMarket } = marketSession;

  if (!market.isOpen) {
    // The 3 market sessions are closed.
    return;
  }

  const manager = new IntervalTriggerManager();

  const bots = {
    onPremarketOpen: {
      days: null,
      hours: [preMarket.last.openHour],
      minutes: preMarket.isOpen ? [5, 6, 7, 8, 9] : [],
      minLockSeconds: 5 * 60,
      callback: onPremarketOpen
    },

    onPremarketClose: {
      days: null,
      hours: [preMarket.last.closeHour],
      minutes: preMarket.isOpen ? [25, 26, 27, 28, 29] : [],
      minLockSeconds: 5 * 60,
      callback: onPremarketClose
    },

    onRegularMarketOpen: {
      days: null,
      hours: [regularMarket.last.openHour],
      minutes: regularMarket.isOpen ? [35, 36, 37, 38, 39] : [],
      minLockSeconds: 5 * 60,
      callback: onRegularMarketOpen
    },

    onRegularMarketClose: {
      days: null,
      hours: [regularMarket.last.closeHour - 1],
      minutes: regularMarket.isOpen ? [55, 56, 57, 58, 59] : [],
      minLockSeconds: 5 * 60,
      callback: onRegularMarketClose
    },

    onPostMarketOpen: {
      days: null,
      hours: [postMarket.last.openHour],
      minutes: postMarket.isOpen ? [5, 6, 7, 8, 9] : [],
      minLockSeconds: 5 * 60,
      callback: onPostMarketOpen
    },

    onPostMarketClose: {
      days: null,
      hours: [(postMarket.last.closeHour + 23) % 24],
      minutes: postMarket.isOpen ? [55, 56, 57, 58, 59] : [],
      minLockSeconds: 5 * 60,
      callback: onPostMarketClose
    }
  };

  await manager.triggers(bots);
};
```

If your GAS deployment does not expose a top-level arrow-function binding as a selectable trigger handler, expose `oneMinuteTrigger` through a named global entrypoint in your build and configure the trigger to call that entrypoint.

### Execution windows

The example uses the standard session hours modeled by `getNyMarketSession()`:

| Session | New York local time |
| --- | --- |
| Pre-market | 04:00–09:30 |
| Regular market | 09:30–16:00 |
| Post-market | 16:00–20:00 |

Each opening handler becomes eligible five minutes after its session opens. Each closing handler becomes eligible five minutes before its session closes. Five consecutive minute values provide tolerance for trigger delays.

| Handler | New York (EST/EDT) | UTC (EST, UTC−5) | UTC (EDT, UTC−4) |
| --- | --- | --- | --- |
| `onPremarketOpen` | 04:05–04:09 | 09:05–09:09 | 08:05–08:09 |
| `onPremarketClose` | 09:25–09:29 | 14:25–14:29 | 13:25–13:29 |
| `onRegularMarketOpen` | 09:35–09:39 | 14:35–14:39 | 13:35–13:39 |
| `onRegularMarketClose` | 15:55–15:59 | 20:55–20:59 | 19:55–19:59 |
| `onPostMarketOpen` | 16:05–16:09 | 21:05–21:09 | 20:05–20:09 |
| `onPostMarketClose` | 19:55–19:59 | 00:55–00:59 (next UTC day) | 23:55–23:59 |

With a 300-second cooldown, each handler can be reserved at most once during its five-minute eligibility window, assuming stable bot IDs and intact cooldown state. The scheduler does not guarantee that an eligible invocation will occur within every window.

### Why this example works

- **UTC and DST:** `getNyMarketSession()` provides UTC opening and closing hours for the actual session, accounting for New York daylight saving time. The scheduler does not apply a hard-coded UTC offset.
- **Trading-day filtering:** `market.isOpen` avoids dispatching outside the extended trading day. The session library excludes weekends and recurring full-day NYSE holidays.
- **Current-session filtering:** `last` describes the most recent occurrence that has opened, which can belong to a previous trading date. Each session's `isOpen` prevents matching historical sessions. An inactive session receives `minutes: []`.
- **UTC midnight rollover:** `(postMarket.last.closeHour + 23) % 24` obtains the preceding UTC hour without generating `-1` when the close occurs at midnight UTC.
- **Weekday handling:** `days: null` is intentional. A Friday post-market close can occur on Saturday UTC during standard time. New York trading-day restrictions are handled by the session library instead of a UTC weekday filter.
- **Stable IDs:** Every handler has its own persistent cooldown, independent of the other five handlers.

The example assumes the session library's fixed opening and closing minutes. If the session model changes, update the handler windows accordingly. Early closures and ad-hoc closures are not modeled by the supplied `getNyMarketSession()` implementation.

## Scheduling and concurrency

A dispatch proceeds as follows:

1. Attempt to acquire the script-wide lock for up to two seconds. Skip the cycle if the lock is unavailable.
2. Validate each bot's configuration and evaluate its current UTC schedule.
3. Read its persistent cooldown only if the schedule matches.
4. Skip the bot if the cooldown is active or malformed.
5. Persist the next cooldown expiration **before** invoking the callback.
6. Await the callback, log any bot-specific error, and continue with the next bot.
7. Release the script lock in `finally`.

The cooldown starts at reservation time, not after callback completion. A five-minute cooldown establishes a minimum interval between reservations; it does not guarantee execution every five minutes. Skipped attempts do not extend it.

A failed reservation write prevents the callback from running. Callback failures do not remove the reservation. A missing cooldown permits an initial execution, while a malformed existing cooldown is logged and left intact for explicit repair.

The script lock remains held while callbacks run. Storage mutations from callbacks can reuse that lock, including through other instances of the same module in the same execution. Nested dispatches are skipped, and `clearLocks()` is prohibited during an active dispatch.

## Persistent storage API

In addition to scheduling, the manager exposes a small JSON-compatible storage API backed by GAS script properties.

| Method | Description | Return value |
| --- | --- | --- |
| `triggers(bots)` | Runs eligible callbacks. | `Promise<void>` |
| `save(key, value, expirationInSeconds = 0)` | Saves or replaces a value with an optional TTL. | `undefined` |
| `get(key)` | Retrieves an active value or the unexpired items in a list. | `number`, `string`, `Array`, `Object`, or `null` |
| `append(key, item, expirationInSeconds = 0)` | Appends a plain object to a list with a per-item TTL. | `true` |
| `purgeExpired()` | Deletes expired values and removes expired list entries. | `{ deletedValues, removedListItems }` |
| `clearLocks()` | Resets this manager's cooldown properties. Development use only. | `number` |

Storage operations may throw on invalid input, lock acquisition failure, or service errors.

### Storage example

```javascript
const manager = new IntervalTriggerManager();

// Save a value for one hour.
manager.save('sessionState', { processed: true }, 60 * 60);

// Append a record that expires after one day.
manager.append('events', { type: 'marketOpen' }, 24 * 60 * 60);

const sessionState = manager.get('sessionState');
const events = manager.get('events');

// Explicitly remove expired data.
const cleanup = manager.purgeExpired();
```

Expiration durations are in seconds; `0` means no expiration. `save()` accepts finite numbers, strings, arrays and plain objects containing JSON-compatible data. `append()` accepts plain objects and cannot extend an active value created with `save()`, even if that value is an array.

`get()` returns `null` for missing, expired or malformed values. A list with no active items returns `[]`. Reads do not automatically delete expired properties. `purgeExpired()` preserves empty lists, malformed records, unrelated properties and cooldowns.

The complete serialized property value is limited to `9 * 1024` UTF-8 bytes by the implementation. Oversized writes are rejected before replacing existing data. GAS also enforces total storage and other service quotas.

## Operational limitations

- GAS time-driven triggers are best-effort, not precision cron jobs. Late or skipped invocations, lock contention and long callbacks can cause an entire execution window to be missed.
- There is no catch-up mechanism for missed schedule windows.
- Cooldowns are per bot ID and script project, not per callback function or across different GAS projects.
- The scheduler does not provide broker-level order idempotency or exactly-once execution. Trading callbacks must reconcile uncertain order outcomes using the broker's actual API before retrying an order.
- A callback that submits an order and subsequently fails still retains its cooldown. Do not automatically reset cooldowns to retry trading operations.
- The supplied market-session implementation excludes recurring full-day holidays but does not model early closes or ad-hoc closures.
- Native GAS execution limits, quotas, and runtime behavior still apply.

## Development and testing

Rebuild after changing the source:

```bash
npm run build
```

If the supplied regression suite is present, run it from the directory containing the module and test file:

```bash
node --test IntervalTriggerManager.test.mjs
```

The suite uses mocked GAS services. Test the webpack bundle, trigger registration, market-session dependency and callback behavior in the actual GAS environment before production deployment.

See `AGENTS.md` for implementation rules, persistent data contracts and compatibility requirements.
