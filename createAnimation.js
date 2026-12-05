import flattenStyle from './flattenStyle';

function compareNumbers(a, b) {
  return a - b;
}

function notNull(value) {
  return value !== null;
}

function parsePosition(value) {
  if (value === 'from') {
    return 0;
  }
  if (value === 'to') {
    return 1;
  }
  const parsed = parseFloat(value, 10);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 1) {
    return null;
  }
  return parsed;
}

const DEFAULT_CACHE_SIZE = 200;

const cache = new Map();
let cacheSize = DEFAULT_CACHE_SIZE;

function readCache(cacheKey) {
  if (!cache.has(cacheKey)) {
    return undefined;
  }

  // Re-insert the entry so the most recently used animations are kept when
  // the cache is full.
  const cached = cache.get(cacheKey);
  cache.delete(cacheKey);
  cache.set(cacheKey, cached);
  return cached;
}

function writeCache(cacheKey, animation) {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  }
  cache.set(cacheKey, animation);

  while (cache.size > cacheSize) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

function getCacheKey(definition) {
  return JSON.stringify(definition);
}

export function configureAnimationCache({ maxEntries = DEFAULT_CACHE_SIZE } = {}) {
  const nextSize = Math.max(0, Math.floor(Number(maxEntries)));
  cacheSize = Number.isFinite(nextSize) ? nextSize : DEFAULT_CACHE_SIZE;

  while (cache.size > cacheSize) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

export function getAnimationCacheSize() {
  return cache.size;
}

export function clearAnimationCache(definition) {
  if (arguments.length === 0) {
    cache.clear();
    return;
  }
  cache.delete(getCacheKey(definition));
}

export function evictAnimationFromCache(definition) {
  clearAnimationCache(definition);
}

export default function createAnimation(definition) {
  const cacheKey = getCacheKey(definition);
  const cached = readCache(cacheKey);
  if (cached) {
    return cached;
  }

  const positions = Object.keys(definition).map(parsePosition).filter(notNull);
  positions.sort(compareNumbers);

  if (positions.length < 2) {
    throw new Error('Animation definitions must have at least two values.');
  }

  const compiled = {};
  if (definition.easing) {
    compiled.easing = definition.easing;
  }
  if (definition.style) {
    compiled.style = definition.style;
  }

  for (let i = 0; i < positions.length; i += 1) {
    const position = positions[i];
    let keyframe = definition[position];
    if (!keyframe) {
      if (position === 0) {
        keyframe = definition.from;
      } else if (position === 1) {
        keyframe = definition.to;
      }
    }
    if (!keyframe) {
      throw new Error('Missing animation keyframe, this should not happen');
    }

    keyframe = flattenStyle(keyframe);
    Object.keys(keyframe).forEach((key) => {
      if (!(key in compiled)) {
        compiled[key] = {
          inputRange: [],
          outputRange: [],
        };
      }
      compiled[key].inputRange.push(position);
      compiled[key].outputRange.push(keyframe[key]);
    });
  }

  writeCache(cacheKey, compiled);

  return compiled;
}
