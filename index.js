import {
  View as CoreView,
  Text as CoreText,
  Image as CoreImage,
} from 'react-native';
import createComponent from './createAnimatableComponent';
import {
  initializeRegistryWithDefinitions,
  restoreAnimationRegistry,
} from './registry';
import * as ANIMATION_DEFINITIONS from './definitions';

initializeRegistryWithDefinitions(ANIMATION_DEFINITIONS, { builtin: true });

// Restoring is asynchronous. Components that ask for an animation while the
// restore is in flight subscribe to the registry and pick the definition up as
// soon as it becomes available.
restoreAnimationRegistry();

export const createAnimatableComponent = createComponent;
export const View = createComponent(CoreView);
export const Text = createComponent(CoreText);
export const Image = createComponent(CoreImage);
export { default as createAnimation } from './createAnimation';
export {
  registerAnimation,
  initializeRegistryWithDefinitions,
  unregisterAnimation,
  clearAnimationRegistry,
  getAnimationByName,
  getAnimationDefinition,
  getAnimationNames,
  getAnimationMetadata,
  getAnimationRegistryState,
  getAnimationRegistryDiagnostics,
  subscribeToAnimation,
  subscribeToAnimationRegistry,
  configureAnimationRegistry,
  setAnimationStorage,
  getAnimationStorage,
  createMemoryStorage,
  restoreAnimationRegistry,
  loadAnimationRegistry,
  whenAnimationRegistryReady,
  persistAnimationRegistry,
  saveAnimationRegistry,
  flushAnimationRegistry,
  flushRegistry,
  setThemeGeneration,
  setGeneration,
  pruneAnimationsBelowWatermark,
  getAnimationStorageKey,
  clearPersistedAnimations,
} from './registry';
export {
  configureAnimationCache,
  clearAnimationCache,
  evictAnimationFromCache,
  getAnimationCacheSize,
} from './createAnimation';
