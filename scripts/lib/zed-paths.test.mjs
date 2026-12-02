import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { zedAgentInstallDir, zedExternalAgentsDirs } from './zed-paths.mjs';

const home = '/home/ada';
const npx = (...parts) => join(...parts, 'registry', 'npx', 'kimi-code');

test('Windows uses %LOCALAPPDATA%\\Zed', () => {
  const dirs = zedExternalAgentsDirs({
    platform: 'win32',
    env: { LOCALAPPDATA: join('/win', 'Local') },
    home: 'C:\\Users\\ada',
  });
  assert.deepEqual(dirs, [join('/win', 'Local', 'Zed', 'external_agents')]);
  assert.equal(
    zedAgentInstallDir({
      platform: 'win32',
      env: { LOCALAPPDATA: join('/win', 'Local') },
      home: 'C:\\Users\\ada',
    }),
    npx(join('/win', 'Local', 'Zed', 'external_agents')),
  );
});

test('Windows falls back to <home>\\AppData\\Local when LOCALAPPDATA is unset', () => {
  assert.deepEqual(
    zedExternalAgentsDirs({ platform: 'win32', env: {}, home: 'C:\\Users\\ada' }),
    [join('C:\\Users\\ada', 'AppData', 'Local', 'Zed', 'external_agents')],
  );
});

test('macOS uses ~/Library/Application Support/Zed', () => {
  assert.deepEqual(
    zedExternalAgentsDirs({ platform: 'darwin', env: {}, home }),
    [join(home, 'Library', 'Application Support', 'Zed', 'external_agents')],
  );
});

test('Linux honours FLATPAK_XDG_DATA_HOME before XDG_DATA_HOME', () => {
  assert.deepEqual(
    zedExternalAgentsDirs({
      platform: 'linux',
      env: { FLATPAK_XDG_DATA_HOME: '/flatpak/data', XDG_DATA_HOME: '/xdg' },
      home,
    }).slice(0, 2),
    [join('/flatpak/data', 'zed', 'external_agents'), join('/xdg', 'zed', 'external_agents')],
  );
});

test('Linux appends the host-visible Flatpak data dir', () => {
  const dirs = zedExternalAgentsDirs({ platform: 'linux', env: {}, home });
  assert.deepEqual(dirs, [
    join(home, '.local', 'share', 'zed', 'external_agents'),
    join(home, '.var', 'app', 'dev.zed.Zed', 'data', 'zed', 'external_agents'),
  ]);
});

test('an existing install wins over the first candidate', () => {
  const flatpak = join(home, '.var', 'app', 'dev.zed.Zed', 'data', 'zed', 'external_agents');
  assert.equal(
    zedAgentInstallDir({
      platform: 'linux',
      env: {},
      home,
      exists: (candidate) => candidate === join(flatpak, 'registry', 'npx', 'kimi-code', 'package.json'),
    }),
    npx(flatpak),
  );
});

test('ZED_EXTERNAL_AGENTS overrides the platform layout', () => {
  assert.equal(
    zedAgentInstallDir({
      platform: 'linux',
      env: { ZED_EXTERNAL_AGENTS: join('/mnt', 'c', 'Users', 'ada', 'AppData', 'Local', 'Zed', 'external_agents') },
      home,
    }),
    npx(join('/mnt', 'c', 'Users', 'ada', 'AppData', 'Local', 'Zed', 'external_agents')),
  );
});

test('a custom agent id changes the final component', () => {
  assert.equal(
    zedAgentInstallDir({ platform: 'darwin', env: {}, home, agentId: 'another-agent' }),
    join(home, 'Library', 'Application Support', 'Zed', 'external_agents', 'registry', 'npx', 'another-agent'),
  );
});
