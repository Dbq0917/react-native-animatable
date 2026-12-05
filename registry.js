import createAnimation, {
  configureAnimationCache,
  evictAnimationFromCache,
} from './createAnimation';

export const ANIMATION_STORAGE_PREFIX = '@react-native-animatable/registry/';

const INDEX_KEY = `${ANIMATION_STORAGE_PREFIX}index`;
const INDEX_BACKUP_KEY = `${ANIMATION_STORAGE_PREFIX}index.backup`;
const ENTRY_KEY_PREFIX = `${ANIMATION_STORAGE_PREFIX}entry/`;
const STORAGE_FORMAT_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 100;
const GLOBAL_MEMORY_STORAGE_KEY = '__reactNativeAnimatableMemoryStorage__';

const registry = new Map();
const builtinRegistry = new Map();
const subscribers = new Set();

let activeGeneration = 0;
let watermark = -Infinity;
let maxEntries = DEFAULT_MAX_ENTRIES;
let storage = null;
let autoPersist = true;
let autoRestore = true;
let restored = false;
let restoring = false;
let restorePromise = null;
let restoreReport = null;
let persistPromise = null;
let dirty = false;
let writeRevision = 0;
let lastIndexSnapshot = null;
let sequence = 0;
let lastPersistError = null;
const diagnostics = {
  corrupted: [],
  evicted: [],
  failedRegistrations: [],
};

function getGlobalObject() {
  if (typeof globalThis !== 'undefined') {
    return globalThis;
  }
  if (typeof global !== 'undefined') {
    return global;
  }
  return {};
}

export function createMemoryStorage(initialValues) {
  const values = new Map();
  if (initialValues instanceof Map) {
    initialValues.forEach((value, key) => values.set(key, value));
  } else if (initialValues) {
    Object.keys(initialValues).forEach((key) => {
      values.set(key, initialValues[key]);
    });
  }

  return {
    async getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async removeItem(key) {
      values.delete(key);
    },
    async getAllKeys() {
      return Array.from(values.keys());
    },
    async multiGet(keys) {
      return keys.map((key) => [key, values.has(key) ? values.get(key) : null]);
    },
    async multiSet(pairs) {
      pairs.forEach(([key, value]) => values.set(key, value));
    },
    clear() {
      values.clear();
    },
    get size() {
      return values.size;
    },
    dump() {
      return new Map(values);
    },
  };
}

function getDefaultStorage() {
  const globalObject = getGlobalObject();

  if (globalObject.localStorage) {
    return {
      async getItem(key) {
        return globalObject.localStorage.getItem(key);
      },
      async setItem(key, value) {
        globalObject.localStorage.setItem(key, value);
      },
      async removeItem(key) {
        globalObject.localStorage.removeItem(key);
      },
    };
  }

  if (!globalObject[GLOBAL_MEMORY_STORAGE_KEY]) {
    globalObject[GLOBAL_MEMORY_STORAGE_KEY] = createMemoryStorage();
  }
  return globalObject[GLOBAL_MEMORY_STORAGE_KEY];
}

function normalizeStorage(nextStorage) {
  if (!nextStorage) {
    return getDefaultStorage();
  }

  // Accept AsyncStorage-like adapters as well as small read/write/delete
  // adapters. Keeping the surface deliberately small makes the registry easy
  // to test without shipping a native storage dependency.
  if (typeof nextStorage.getItem === 'function') {
    return nextStorage;
  }
  if (typeof nextStorage.read === 'function') {
    return {
      async getItem(key) {
        return nextStorage.read(key);
      },
      async setItem(key, value) {
        return nextStorage.write(key, value);
      },
      async removeItem(key) {
        if (typeof nextStorage.delete === 'function') {
          return nextStorage.delete(key);
        }
        if (typeof nextStorage.remove === 'function') {
          return nextStorage.remove(key);
        }
        return undefined;
      },
      async getAllKeys() {
        if (typeof nextStorage.keys === 'function') {
          return nextStorage.keys();
        }
        return undefined;
      },
    };
  }
  if (typeof nextStorage.get === 'function') {
    return {
      async getItem(key) {
        return nextStorage.get(key);
      },
      async setItem(key, value) {
        return nextStorage.set(key, value);
      },
      async removeItem(key) {
        return nextStorage.remove(key);
      },
      async getAllKeys() {
        if (typeof nextStorage.keys === 'function') {
          return nextStorage.keys();
        }
        return undefined;
      },
    };
  }

  throw new Error(
    'Animation storage must implement getItem/setItem/removeItem or read/write',
  );
}

export function setAnimationStorage(nextStorage, options = {}) {
  storage = normalizeStorage(nextStorage);
  restored = false;
  restorePromise = null;
  lastIndexSnapshot = null;

  if (options.reset) {
    registry.forEach((entry, name) => {
      if (!entry.builtin) {
        registry.delete(name);
      }
    });
    sequence = 0;
  }

  if (options.restore !== false && autoRestore) {
    restoreAnimationRegistry();
  }
}

export function getAnimationStorage() {
  if (!storage) {
    storage = getDefaultStorage();
  }
  return storage;
}

export function configureAnimationRegistry(options = {}) {
  if (options.storage !== undefined) {
    setAnimationStorage(options.storage, { restore: false });
  }
  if (options.maxEntries !== undefined) {
    maxEntries = normalizeMaxEntries(options.maxEntries);
    enforceMaxEntries();
  }
  if (options.maxCacheEntries !== undefined) {
    configureAnimationCache({ maxEntries: options.maxCacheEntries });
  }
  if (options.generation !== undefined) {
    activeGeneration = options.generation;
  }
  if (options.watermark !== undefined) {
    watermark = options.watermark;
  }
  if (options.autoPersist !== undefined) {
    autoPersist = Boolean(options.autoPersist);
  }
  if (options.autoRestore !== undefined) {
    autoRestore = Boolean(options.autoRestore);
  }
  if (options.prune) {
    pruneAnimationsBelowWatermark();
  }
  if (options.restore && options.storage !== undefined) {
    restoreAnimationRegistry({ force: true });
  }
  return getAnimationRegistryState();
}

function normalizeMaxEntries(value) {
  const next = Math.floor(Number(value));
  return Number.isFinite(next) && next >= 0 ? next : DEFAULT_MAX_ENTRIES;
}

function normalizeGeneration(generation) {
  return generation === undefined || generation === null
    ? activeGeneration
    : generation;
}

function compareGenerations(a, b) {
  if (a === b) {
    return 0;
  }
  return a > b ? 1 : -1;
}

function compareEntries(a, b) {
  if (a.generation !== b.generation) {
    return compareGenerations(a.generation, b.generation);
  }
  return a.sequence - b.sequence;
}

function getEntryStorageKey(name) {
  return `${ENTRY_KEY_PREFIX}${encodeURIComponent(name)}`;
}

function getNameFromStorageKey(key) {
  if (!key || !key.startsWith(ENTRY_KEY_PREFIX)) {
    return null;
  }
  try {
    return decodeURIComponent(key.slice(ENTRY_KEY_PREFIX.length));
  } catch (error) {
    return null;
  }
}

function isAnimationDefinition(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value).some((key) => {
    if (key === 'from' || key === 'to') {
      return true;
    }
    const position = parseFloat(key);
    return !Number.isNaN(position) && position >= 0 && position <= 1;
  });
}

function makeEntry(name, animation, options = {}) {
  let definition = options.definition || null;
  let compiledAnimation = animation;

  if (definition) {
    // The stored definition is what gets replayed later, for instance when a
    // theme generation is pruned and the builtin copy takes over again, so the
    // compiled form has to be derived from it even when the caller passed the
    // definition explicitly. Keeping the raw definition here makes
    // getAnimationByName return an unusable object.
    if (isAnimationDefinition(definition)) {
      compiledAnimation = createAnimation(definition);
    }
  } else if (isAnimationDefinition(animation)) {
    definition = animation;
    compiledAnimation = createAnimation(definition);
  }

  if (!compiledAnimation || typeof compiledAnimation !== 'object') {
    throw new Error(`Invalid animation definition for "${name}"`);
  }

  return {
    name,
    animation: compiledAnimation,
    definition,
    generation: normalizeGeneration(options.generation),
    sequence: options.sequence === undefined ? sequence : options.sequence,
    updatedAt: options.updatedAt || Date.now(),
    builtin: Boolean(options.builtin),
  };
}

function invalidateEntryCache(entry) {
  if (!entry) {
    return;
  }
  if (entry.definition) {
    evictAnimationFromCache(entry.definition);
  }
  if (entry.animation) {
    evictAnimationFromCache(entry.animation);
  }
}

function emit(event) {
  subscribers.forEach((subscriber) => {
    try {
      subscriber(event);
    } catch (error) {
      // A broken subscriber must not prevent other mounted components from
      // receiving the update.
    }
  });
}

function emitRegistration(entry, reason, previous) {
  emit({
    type: 'registered',
    name: entry.name,
    animation: entry.animation,
    definition: entry.definition,
    generation: entry.generation,
    reason,
    previous,
  });
}

function emitUnregistration(name, entry, reason) {
  emit({
    type: 'unregistered',
    name,
    animation: entry ? entry.animation : undefined,
    definition: entry ? entry.definition : undefined,
    generation: entry ? entry.generation : undefined,
    reason,
  });
}

function restoreBuiltinFallback(name, reason) {
  const builtin = builtinRegistry.get(name);
  if (!builtin) {
    return false;
  }
  registry.set(name, builtin);
  emitRegistration(builtin, reason);
  return true;
}

function commitEntry(entry, options = {}) {
  const existing = registry.get(entry.name);

  if (
    existing &&
    !existing.builtin &&
    !entry.builtin &&
    compareGenerations(entry.generation, existing.generation) < 0
  ) {
    // Older theme generations never overwrite newer definitions.
    return false;
  }
  if (existing && options.replace === false) {
    return false;
  }

  if (existing) {
    invalidateEntryCache(existing);
  }

  registry.set(entry.name, entry);

  if (entry.builtin) {
    builtinRegistry.set(entry.name, entry);
  }

  enforceMaxEntries({
    protectedName: entry.name,
    notify: options.notify !== false,
  });

  if (options.notify !== false) {
    emitRegistration(entry, options.reason || 'registered', existing);
  }
  if (options.persist !== false) {
    schedulePersist();
  }
  return true;
}

export function registerAnimation(animationName, animation, options = {}) {
  if (typeof animationName !== 'string' || !animationName) {
    return false;
  }

  const normalizedOptions =
    typeof options === 'number' ? { generation: options } : options || {};

  try {
    sequence += 1;
    const entry = makeEntry(animationName, animation, {
      ...normalizedOptions,
      sequence,
    });
    return commitEntry(entry, normalizedOptions);
  } catch (error) {
    diagnostics.failedRegistrations.push({
      name: animationName,
      message: error.message,
    });
    return false;
  }
}

export function initializeRegistryWithDefinitions(definitions, options = {}) {
  if (!definitions || typeof definitions !== 'object') {
    return { registered: [], failed: [] };
  }

  const registered = [];
  const failed = [];
  Object.keys(definitions).forEach((animationName) => {
    try {
      createAnimation(definitions[animationName]);
      sequence += 1;
      const entry = makeEntry(animationName, definitions[animationName], {
        ...options,
        definition: definitions[animationName],
        generation: options.generation,
        sequence,
      });
      if (commitEntry(entry, options)) {
        registered.push(animationName);
      } else {
        failed.push(animationName);
      }
    } catch (error) {
      diagnostics.failedRegistrations.push({
        name: animationName,
        message: error.message,
      });
      failed.push(animationName);
    }
  });

  return { registered, failed };
}

export function unregisterAnimation(animationName, options = {}) {
  const entry = registry.get(animationName);
  if (!entry) {
    return false;
  }

  invalidateEntryCache(entry);
  registry.delete(animationName);

  const fallback = !entry.builtin
    ? restoreBuiltinFallback(animationName, 'builtin-restored')
    : false;

  if (!fallback) {
    emitUnregistration(animationName, entry, options.reason || 'unregistered');
  }
  if (entry.builtin) {
    builtinRegistry.delete(animationName);
  }
  if (options.persist !== false) {
    schedulePersist();
  }
  return true;
}

export function clearAnimationRegistry(options = {}) {
  registry.forEach((entry, name) => {
    if (options.includeBuiltins || !entry.builtin) {
      invalidateEntryCache(entry);
      registry.delete(name);
      emitUnregistration(name, entry, 'cleared');
    }
  });
  if (options.includeBuiltins) {
    builtinRegistry.clear();
  }
  if (options.persist !== false) {
    schedulePersist();
  }
}

export function getAnimationByName(animationName) {
  const entry = registry.get(animationName);
  if (!entry) {
    return undefined;
  }
  sequence += 1;
  entry.sequence = sequence;
  return entry.animation;
}

export function getAnimationDefinition(animationName) {
  const entry = registry.get(animationName);
  return entry ? entry.definition : undefined;
}

export function getAnimationMetadata(animationName) {
  const entry = registry.get(animationName);
  if (!entry) {
    return undefined;
  }
  return {
    name: entry.name,
    generation: entry.generation,
    builtin: entry.builtin,
    updatedAt: entry.updatedAt,
    hasDefinition: Boolean(entry.definition),
  };
}

export function getAnimationNames() {
  return Array.from(registry.keys());
}

export function subscribeToAnimationRegistry(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

export function subscribeToAnimation(animationName, listener) {
  return subscribeToAnimationRegistry((event) => {
    if (event.name === animationName) {
      listener(event);
    }
  });
}

function getRuntimeEntries() {
  return Array.from(registry.values()).filter((entry) => !entry.builtin);
}

function evictEntry(entry, reason) {
  invalidateEntryCache(entry);
  registry.delete(entry.name);
  diagnostics.evicted.push({
    name: entry.name,
    reason,
    generation: entry.generation,
  });

  if (!restoreBuiltinFallback(entry.name, reason)) {
    emitUnregistration(entry.name, entry, reason);
  }
}

function enforceMaxEntries(options = {}) {
  let runtimeEntries = getRuntimeEntries();

  while (runtimeEntries.length > maxEntries) {
    const candidates = runtimeEntries.filter(
      (entry) => entry.name !== options.protectedName,
    );
    if (!candidates.length) {
      break;
    }
    candidates.sort(compareEntries);
    const victim = candidates[0];
    if (options.notify !== false) {
      evictEntry(victim, 'max-entries');
    } else {
      invalidateEntryCache(victim);
      registry.delete(victim.name);
      restoreBuiltinFallback(victim.name, 'max-entries');
    }
    runtimeEntries = getRuntimeEntries();
  }

  if (runtimeEntries.length > maxEntries) {
    // If every remaining runtime entry is protected, remove the oldest one
    // anyway: the cap is a hard limit.
    const victim = runtimeEntries.sort(compareEntries)[0];
    if (victim) {
      evictEntry(victim, 'max-entries');
    }
  }
}

export function pruneAnimationsBelowWatermark(level = watermark) {
  const nextWatermark = level;
  watermark = nextWatermark;
  const pruned = [];

  getRuntimeEntries().forEach((entry) => {
    if (compareGenerations(entry.generation, nextWatermark) < 0) {
      pruned.push(entry.name);
      evictEntry(entry, 'watermark');
    }
  });

  if (pruned.length) {
    schedulePersist();
  }
  return pruned;
}

export function setThemeGeneration(generation, options = {}) {
  activeGeneration = generation;
  const nextWatermark =
    options.watermark === undefined ? generation : options.watermark;
  const pruned = pruneAnimationsBelowWatermark(nextWatermark);
  schedulePersist();
  return pruned;
}

export function getAnimationRegistryState() {
  return {
    generation: activeGeneration,
    watermark,
    maxEntries,
    runtimeEntries: getRuntimeEntries().length,
    totalEntries: registry.size,
    restored,
    names: getAnimationNames(),
  };
}

export function getAnimationRegistryDiagnostics() {
  return {
    ...restoreReport,
    corrupted: diagnostics.corrupted.slice(),
    evicted: diagnostics.evicted.slice(),
    failedRegistrations: diagnostics.failedRegistrations.slice(),
    lastPersistError: lastPersistError ? String(lastPersistError.message) : null,
  };
}

function serializeEntry(entry) {
  let definition = entry.definition;
  if (definition) {
    try {
      // Ensure the definition can be persisted before writing the entry.
      JSON.stringify(definition);
    } catch (error) {
      definition = null;
    }
  }

  return JSON.stringify({
    version: STORAGE_FORMAT_VERSION,
    name: entry.name,
    generation: entry.generation,
    updatedAt: entry.updatedAt,
    sequence: entry.sequence,
    definition,
    animation: entry.animation,
  });
}

function serializeIndex(revision) {
  const entries = getRuntimeEntries();
  return JSON.stringify({
    version: STORAGE_FORMAT_VERSION,
    revision,
    generation: activeGeneration,
    watermark: Number.isFinite(watermark) ? watermark : null,
    names: entries.map((entry) => entry.name),
  });
}

function parseJson(value) {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function isValidEntryRecord(record) {
  return Boolean(
    record &&
      typeof record === 'object' &&
      typeof record.name === 'string' &&
      record.name &&
      (record.animation || record.definition),
  );
}

async function readValue(key) {
  const adapter = getAnimationStorage();
  return adapter.getItem(key);
}

async function readManyValues(keys) {
  const adapter = getAnimationStorage();
  if (keys.length === 0) {
    return [];
  }
  if (typeof adapter.multiGet === 'function') {
    const result = await adapter.multiGet(keys);
    if (Array.isArray(result)) {
      return result;
    }
  }
  return Promise.all(keys.map(async (key) => [key, await adapter.getItem(key)]));
}

async function writeManyValues(pairs) {
  const adapter = getAnimationStorage();
  if (typeof adapter.multiSet === 'function') {
    await adapter.multiSet(pairs);
    return;
  }
  await Promise.all(pairs.map(([key, value]) => adapter.setItem(key, value)));
}

async function removeValue(key) {
  const adapter = getAnimationStorage();
  await adapter.removeItem(key);
}

async function listStorageKeys() {
  const adapter = getAnimationStorage();
  if (typeof adapter.getAllKeys === 'function') {
    const keys = await adapter.getAllKeys();
    return Array.isArray(keys) ? keys : null;
  }
  if (typeof adapter.keys === 'function') {
    const keys = await adapter.keys();
    return Array.isArray(keys) ? keys : null;
  }
  return null;
}

async function readIndex() {
  const values = await readManyValues([INDEX_KEY, INDEX_BACKUP_KEY]);
  const candidates = values
    .map(([key, value]) => ({ key, index: parseJson(value) }))
    .filter(({ index }) => index && Array.isArray(index.names));

  values.forEach(([key, value]) => {
    if (value && !parseJson(value)) {
      diagnostics.corrupted.push(key);
    }
  });

  if (!candidates.length) {
    return null;
  }
  candidates.sort((a, b) => (b.index.revision || 0) - (a.index.revision || 0));
  return candidates[0].index;
}

async function writeSnapshot() {
  const adapter = getAnimationStorage();
  const entries = getRuntimeEntries();
  const entryPairs = [];
  const failedNames = [];

  entries.forEach((entry) => {
    try {
      entryPairs.push([getEntryStorageKey(entry.name), serializeEntry(entry)]);
    } catch (error) {
      failedNames.push(entry.name);
      diagnostics.failedRegistrations.push({
        name: entry.name,
        message: error.message,
      });
    }
  });

  const knownKeys = await listStorageKeys();
  if (knownKeys) {
    const desiredKeys = new Set(entryPairs.map(([key]) => key));
    const staleKeys = knownKeys.filter(
      (key) => key.startsWith(ENTRY_KEY_PREFIX) && !desiredKeys.has(key),
    );
    await Promise.all(staleKeys.map((key) => removeValue(key)));
  }

  // Entries are independent records, so a corrupt or interrupted write can
  // only lose the entry being written.
  await writeManyValues(entryPairs);

  writeRevision += 1;
  const nextIndex = serializeIndex(writeRevision);

  if (lastIndexSnapshot) {
    await adapter.setItem(INDEX_BACKUP_KEY, lastIndexSnapshot);
  } else {
    const oldIndex = await readValue(INDEX_KEY);
    if (oldIndex) {
      await adapter.setItem(INDEX_BACKUP_KEY, oldIndex);
    }
  }
  await adapter.setItem(INDEX_KEY, nextIndex);
  lastIndexSnapshot = nextIndex;

  return { written: entryPairs.length, failed: failedNames };
}

async function runPersistLoop() {
  while (dirty) {
    dirty = false;
    try {
      await writeSnapshot();
      lastPersistError = null;
    } catch (error) {
      lastPersistError = error;
    }
  }
}

function schedulePersist() {
  if (!autoPersist) {
    return null;
  }
  dirty = true;
  if (!persistPromise) {
    persistPromise = Promise.resolve()
      .then(runPersistLoop)
      .finally(() => {
        persistPromise = null;
      });
  }
  return persistPromise;
}

export function persistAnimationRegistry() {
  dirty = true;
  if (!persistPromise) {
    persistPromise = Promise.resolve()
      .then(runPersistLoop)
      .finally(() => {
        persistPromise = null;
      });
  }
  return persistPromise;
}

export function flushAnimationRegistry() {
  if (!dirty && !persistPromise) {
    return Promise.resolve();
  }
  return schedulePersist() || Promise.resolve();
}

export function whenAnimationRegistryReady() {
  if (restored) {
    return Promise.resolve(restoreReport);
  }
  return restoreAnimationRegistry();
}

async function restoreRuntimeEntries(index) {
  const names = [];
  const keySet = new Set();

  if (index) {
    index.names.forEach((name) => {
      if (typeof name === 'string' && name) {
        names.push(name);
        keySet.add(getEntryStorageKey(name));
      }
    });
  }

  const allKeys = await listStorageKeys();
  if (allKeys) {
    allKeys.forEach((key) => {
      if (key.startsWith(ENTRY_KEY_PREFIX)) {
        const name = getNameFromStorageKey(key);
        if (name && !keySet.has(key)) {
          names.push(name);
          keySet.add(key);
        }
      }
    });
  }

  const keys = Array.from(keySet);
  const values = await readManyValues(keys);
  const records = [];

  values.forEach(([key, value]) => {
    const nameFromKey = getNameFromStorageKey(key);
    const record = parseJson(value);
    if (!isValidEntryRecord(record)) {
      diagnostics.corrupted.push(nameFromKey || key);
      removeValue(key).catch(() => {});
      return;
    }
    records.push({ key, name: nameFromKey || record.name, record });
  });

  const skipped = [];
  const loaded = [];
  const sortedRecords = records.sort((a, b) => {
    const sequenceA = a.record.sequence || 0;
    const sequenceB = b.record.sequence || 0;
    if (sequenceA !== sequenceB) {
      return sequenceA - sequenceB;
    }
    return (a.record.updatedAt || 0) - (b.record.updatedAt || 0);
  });

  sortedRecords.forEach(({ key, name, record }) => {
    const generation =
      record.generation === undefined ? activeGeneration : record.generation;
    if (compareGenerations(generation, watermark) < 0) {
      skipped.push(name);
      removeValue(key).catch(() => {});
      return;
    }

    try {
      const animation = record.definition
        ? createAnimation(record.definition)
        : record.animation;
      if (!animation || typeof animation !== 'object') {
        throw new Error('Missing compiled animation');
      }
      sequence += 1;
      const entry = makeEntry(name, animation, {
        definition: record.definition || null,
        generation,
        sequence,
        updatedAt: record.updatedAt,
      });
      if (commitEntry(entry, { notify: false, persist: false })) {
        loaded.push(name);
      } else {
        skipped.push(name);
      }
    } catch (error) {
      diagnostics.corrupted.push(name);
      removeValue(key).catch(() => {});
    }
  });

  enforceMaxEntries({ notify: false });

  return { loaded, skipped, corrupted: diagnostics.corrupted.length };
}

export function restoreAnimationRegistry(storageOrOptions, maybeOptions) {
  let options = maybeOptions || {};
  if (storageOrOptions && typeof storageOrOptions === 'object') {
    const looksLikeStorage =
      storageOrOptions.getItem || storageOrOptions.read || storageOrOptions.get;
    if (looksLikeStorage) {
      setAnimationStorage(storageOrOptions, { restore: false });
    } else {
      options = storageOrOptions;
    }
  }

  if (!options.force && restored) {
    return Promise.resolve(restoreReport);
  }
  if (!options.force && restorePromise) {
    return restorePromise;
  }

  restorePromise = (async () => {
    restoring = true;
    const index = await readIndex();
    if (index) {
      if (index.watermark !== undefined && index.watermark !== null) {
        watermark = index.watermark;
      }
      if (index.generation !== undefined) {
        activeGeneration = index.generation;
      }
      writeRevision = Math.max(writeRevision, index.revision || 0);
      lastIndexSnapshot = null;
    }
    const result = await restoreRuntimeEntries(index);
    restoreReport = {
      ...result,
      restoredAt: Date.now(),
    };
    restored = true;
    restoring = false;
    emit({ type: 'restored', report: restoreReport });
    return restoreReport;
  })().catch((error) => {
    restoring = false;
    restored = true;
    restoreReport = {
      loaded: [],
      skipped: [],
      corrupted: diagnostics.corrupted.length,
      error: String(error.message),
      restoredAt: Date.now(),
    };
    emit({ type: 'restored', report: restoreReport });
    return restoreReport;
  });

  return restorePromise;
}

export function clearPersistedAnimations() {
  dirty = true;
  lastIndexSnapshot = null;
  return Promise.resolve()
    .then(async () => {
      const keys = await listStorageKeys();
      if (keys) {
        await Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith(ENTRY_KEY_PREFIX) ||
                key === INDEX_KEY ||
                key === INDEX_BACKUP_KEY,
            )
            .map((key) => removeValue(key)),
        );
      } else {
        await Promise.all([
          removeValue(INDEX_KEY),
          removeValue(INDEX_BACKUP_KEY),
        ]);
      }
      dirty = false;
    })
    .catch((error) => {
      lastPersistError = error;
    });
}

export function getAnimationStorageKey(animationName) {
  return getEntryStorageKey(animationName);
}

// Common aliases keep the API discoverable without changing the shape of the
// original registry functions.
export {
  configureAnimationRegistry as configureRegistry,
  restoreAnimationRegistry as loadAnimationRegistry,
  persistAnimationRegistry as saveAnimationRegistry,
  flushAnimationRegistry as flushRegistry,
  unregisterAnimation as removeAnimation,
  clearAnimationRegistry as clearRegistry,
  subscribeToAnimationRegistry as subscribe,
  setThemeGeneration as setGeneration,
};
