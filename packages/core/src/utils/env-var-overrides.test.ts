import { applyEnvVarOverrides } from './env-var-overrides';
import type { Collection, EnvironmentsData, EnvironmentVariable, Folder } from '../types';

const v = (key: string, value: string): EnvironmentVariable => ({ key, value, enabled: true });

const envData = (activeId: string | null): EnvironmentsData => ({
  activeId,
  globalVariables: [v('token', 'global-token'), v('region', 'eu')],
  environments: [
    { id: 'env-1', name: 'Dev', variables: [v('token', ''), v('baseUrl', 'http://dev')] },
    { id: 'env-2', name: 'Prod', variables: [v('token', 'prod-token')] },
  ],
});

const collection = (): Collection => ({
  id: 'col-1',
  name: 'API',
  variables: [v('token', 'collection-token'), v('baseUrl', 'http://collection')],
  items: [
    {
      type: 'folder',
      id: 'f-1',
      name: 'Folder',
      variables: [v('token', 'folder-token'), v('page', '1')],
      children: [
        { type: 'folder', id: 'f-2', name: 'Inner', variables: [v('token', 'inner-token')], children: [] },
      ],
    },
  ],
} as unknown as Collection);

describe('applyEnvVarOverrides', () => {
  it('replaces a variable the active environment defines, even an empty one', () => {
    const result = applyEnvVarOverrides(envData('env-1'), [v('token', 'cli-token')]);
    const active = result.envData.environments.find(e => e.id === 'env-1')!;

    expect(active.variables).toEqual([v('baseUrl', 'http://dev'), v('token', 'cli-token')]);
  });

  it('removes the name from the globals so the pair is the only definition', () => {
    const result = applyEnvVarOverrides(envData('env-1'), [v('token', 'cli-token')]);

    expect(result.envData.globalVariables).toEqual([v('region', 'eu')]);
  });

  it('leaves the other environments alone', () => {
    const result = applyEnvVarOverrides(envData('env-1'), [v('token', 'cli-token')]);

    expect(result.envData.environments.find(e => e.id === 'env-2')!.variables).toEqual([v('token', 'prod-token')]);
  });

  it('puts the pairs in the globals when no environment is active', () => {
    const result = applyEnvVarOverrides(envData(null), [v('token', 'cli-token'), v('extra', 'x')]);

    expect(result.envData.globalVariables).toEqual([v('region', 'eu'), v('token', 'cli-token'), v('extra', 'x')]);
    expect(result.envData.environments).toEqual(envData(null).environments);
  });

  it('removes the name from the collection, every folder, and the extra lists', () => {
    const dotenv = [v('token', 'dotenv-token'), v('other', 'kept')];
    const result = applyEnvVarOverrides(envData('env-1'), [v('token', 'cli-token')], {
      collection: collection(),
      layers: [dotenv],
    });

    expect(result.collection!.variables).toEqual([v('baseUrl', 'http://collection')]);
    const folder = result.collection!.items[0] as Folder;
    expect(folder.variables).toEqual([v('page', '1')]);
    expect((folder.children[0] as Folder).variables).toEqual([]);
    expect(result.layers).toEqual([[v('other', 'kept')]]);
  });

  it('uses the last pair when a name is given twice', () => {
    const result = applyEnvVarOverrides(envData('env-1'), [v('token', 'first'), v('token', 'second')]);
    const active = result.envData.environments.find(e => e.id === 'env-1')!;

    expect(active.variables.filter(x => x.key === 'token')).toEqual([v('token', 'second')]);
  });

  it('does not modify its inputs', () => {
    const data = envData('env-1');
    const col = collection();
    const dotenv = [v('token', 'dotenv-token')];
    const before = JSON.stringify({ data, col, dotenv });

    applyEnvVarOverrides(data, [v('token', 'cli-token')], { collection: col, layers: [dotenv] });

    expect(JSON.stringify({ data, col, dotenv })).toBe(before);
  });

  it('returns everything unchanged when there are no pairs', () => {
    const data = envData('env-1');
    const col = collection();
    const result = applyEnvVarOverrides(data, [], { collection: col });

    expect(result.envData).toBe(data);
    expect(result.collection).toBe(col);
    expect(result.layers).toEqual([]);
  });
});
