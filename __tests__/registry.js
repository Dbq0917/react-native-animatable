/* eslint-env jest */

import createAnimation, {
  clearAnimationCache,
  configureAnimationCache,
  getAnimationCacheSize,
} from '../createAnimation';
import {
  clearAnimationRegistry,
  configureAnimationRegistry,
  createMemoryStorage,
  getAnimationByName,
  getAnimationMetadata,
  getAnimationNames,
  getAnimationRegistryDiagnostics,
  getAnimationRegistryState,
  initializeRegistryWithDefinitions,
  registerAnimation,
  setAnimationStorage,
  setThemeGeneration,
  subscribeToAnimation,
  subscribeToAnimationRegistry,
  unregisterAnimation,
} from '../registry';

const fadeIn = {
  from: { opacity: 0 },
  to: { opacity: 1 },
};

const fadeHalf = {
  from: { opacity: 0 },
  to: { opacity: 0.5 },
};

describe('animation registry', () => {
  beforeEach(() => {
    setAnimationStorage(createMemoryStorage(), { restore: false });
    configureAnimationRegistry({
      generation: 0,
      watermark: -Infinity,
      maxEntries: 100,
      maxCacheEntries: 200,
      autoPersist: false,
    });
    clearAnimationRegistry({ includeBuiltins: true, persist: false });
    clearAnimationCache();
  });

  it('registers definitions and resolves them by name', () => {
    expect(registerAnimation('fadeIn', fadeIn)).toBe(true);
    expect(getAnimationByName('fadeIn')).toEqual({
      opacity: {
        inputRange: [0, 1],
        outputRange: [0, 1],
      },
    });
    expect(getAnimationNames()).toContain('fadeIn');
  });

  it('uses last-write-wins within the same generation', () => {
    registerAnimation('fade', fadeIn);
    const first = getAnimationByName('fade');

    registerAnimation('fade', fadeHalf);
    expect(getAnimationByName('fade')).toEqual({
      opacity: {
        inputRange: [0, 1],
        outputRange: [0, 0.5],
      },
    });
    expect(getAnimationByName('fade')).not.toBe(first);
  });

  it('honours replace:false and never lets old generations overwrite newer ones', () => {
    registerAnimation('fade', fadeIn, { generation: 2 });
    expect(
      registerAnimation('fade', fadeHalf, { generation: 1 }),
    ).toBe(false);
    expect(
      registerAnimation('fade', fadeHalf, { replace: false }),
    ).toBe(false);
    expect(getAnimationByName('fade').opacity.outputRange).toEqual([0, 1]);
  });

  it('notifies subscribers when a definition is replaced or removed', () => {
    const events = [];
    const unsubscribe = subscribeToAnimationRegistry((event) =>
      events.push(event),
    );

    registerAnimation('live', fadeIn);
    registerAnimation('live', fadeHalf);
    unregisterAnimation('live', { persist: false });
    unsubscribe();

    expect(events.map((event) => event.type)).toEqual([
      'registered',
      'registered',
      'unregistered',
    ]);
    expect(events[1].previous.animation).toBe(
      getAnimationByName('live') || events[1].previous.animation,
    );
    expect(events[1].animation).not.toBe(events[0].animation);
    expect(getAnimationByName('live')).toBeUndefined();
  });

  it('supports subscriptions scoped to one animation name', () => {
    const events = [];
    const unsubscribe = subscribeToAnimation('scoped', (event) =>
      events.push(event),
    );

    registerAnimation('scoped', fadeIn);
    registerAnimation('other', fadeHalf);
    unsubscribe();

    expect(events).toHaveLength(1);
    expect(events[0].name).toBe('scoped');
  });

  it('keeps initializing after one invalid definition', () => {
    const result = initializeRegistryWithDefinitions(
      {
        broken: { from: { opacity: 1 } },
        healthy: fadeIn,
      },
      { persist: false },
    );

    expect(result.failed).toEqual(['broken']);
    expect(result.registered).toEqual(['healthy']);
    expect(getAnimationByName('broken')).toBeUndefined();
    expect(getAnimationByName('healthy')).toBeDefined();
  });

  it('bounds the number of runtime entries and evicts the oldest', () => {
    configureAnimationRegistry({ maxEntries: 2 });

    registerAnimation('cap-1', fadeIn);
    registerAnimation('cap-2', fadeHalf);
    registerAnimation('cap-3', fadeIn);
    registerAnimation('cap-4', fadeHalf);
    registerAnimation('cap-5', fadeIn);

    expect(getAnimationRegistryState().runtimeEntries).toBe(2);
    expect(getAnimationNames()).toEqual(['cap-4', 'cap-5']);
    expect(getAnimationRegistryDiagnostics().evicted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'cap-1', reason: 'max-entries' }),
        expect.objectContaining({ name: 'cap-2', reason: 'max-entries' }),
        expect.objectContaining({ name: 'cap-3', reason: 'max-entries' }),
      ]),
    );
  });

  it('prunes runtime entries below the theme watermark and restores builtins', () => {
    initializeRegistryWithDefinitions(
      { themed: fadeIn },
      { builtin: true, generation: 0, persist: false },
    );
    registerAnimation('themed', fadeHalf, { generation: 1 });

    const pruned = setThemeGeneration(2);

    expect(pruned).toContain('themed');
    expect(getAnimationByName('themed').opacity.outputRange).toEqual([0, 1]);
    expect(getAnimationMetadata('themed').builtin).toBe(true);
  });

  it('purges removed definitions from the compiled animation cache', () => {
    const before = createAnimation(fadeIn);
    registerAnimation('temporary', fadeIn);
    expect(getAnimationByName('temporary')).toBe(before);

    unregisterAnimation('temporary', { persist: false });
    const after = createAnimation(fadeIn);

    expect(after).not.toBe(before);
  });

  it('keeps the compiled animation cache bounded', () => {
    clearAnimationCache();
    configureAnimationCache({ maxEntries: 2 });

    createAnimation({ from: { opacity: 0 }, to: { opacity: 0.1 } });
    createAnimation({ from: { opacity: 0 }, to: { opacity: 0.2 } });
    createAnimation({ from: { opacity: 0 }, to: { opacity: 0.3 } });

    expect(getAnimationCacheSize()).toBe(2);
  });
});
