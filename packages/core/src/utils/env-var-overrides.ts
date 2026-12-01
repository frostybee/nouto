import type { Collection, CollectionItem, EnvironmentsData, EnvironmentVariable } from '../types';
import { isFolder } from '../types';

export interface EnvVarOverrideResult {
  envData: EnvironmentsData;
  /** The collection without the overridden variables, when one was given. */
  collection?: Collection;
  /** The extra variable lists (for example a dotenv file) without the overridden variables. */
  layers: EnvironmentVariable[][];
}

/**
 * Make command-line variable pairs win over every other variable source.
 *
 * The runner and the benchmark look a variable up in several lists and take the
 * first match, so a pair that is only added to one list loses to any earlier
 * definition, even an empty one. This removes the overridden names from every
 * source (global variables, the active environment, the collection and its
 * folders, and any extra lists) and then adds the pairs to the active
 * environment, or to the global variables when no environment is active.
 * Scripts read both of those, so they see the pairs too.
 *
 * Nothing passed in is modified. When a name is given more than once, the last
 * pair wins.
 */
export function applyEnvVarOverrides(
  envData: EnvironmentsData,
  overrides: EnvironmentVariable[],
  options: { collection?: Collection; layers?: EnvironmentVariable[][] } = {},
): EnvVarOverrideResult {
  const layers = options.layers ?? [];
  if (overrides.length === 0) {
    return { envData, collection: options.collection, layers };
  }

  const byKey = new Map<string, EnvironmentVariable>();
  for (const pair of overrides) {
    byKey.delete(pair.key);
    byKey.set(pair.key, pair);
  }
  const pairs = Array.from(byKey.values());
  const without = (variables: EnvironmentVariable[] | undefined): EnvironmentVariable[] =>
    (variables || []).filter(v => !byKey.has(v.key));

  const activeEnv = envData.activeId
    ? envData.environments.find(e => e.id === envData.activeId)
    : undefined;

  const nextEnvData: EnvironmentsData = {
    ...envData,
    globalVariables: activeEnv
      ? without(envData.globalVariables)
      : [...without(envData.globalVariables), ...pairs],
    environments: envData.environments.map(env =>
      env === activeEnv ? { ...env, variables: [...without(env.variables), ...pairs] } : env,
    ),
  };

  const stripItems = (items: CollectionItem[]): CollectionItem[] =>
    items.map(item =>
      isFolder(item)
        ? {
            ...item,
            ...(item.variables ? { variables: without(item.variables) } : {}),
            children: stripItems(item.children),
          }
        : item,
    );

  const collection = options.collection
    ? {
        ...options.collection,
        ...(options.collection.variables ? { variables: without(options.collection.variables) } : {}),
        items: stripItems(options.collection.items),
      }
    : undefined;

  return { envData: nextEnvData, collection, layers: layers.map(without) };
}
