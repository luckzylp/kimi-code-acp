/**
 * Where Zed keeps a registry agent's npx install, per platform.
 *
 * Zed resolves `external_agents_dir()` as `<data_dir>/external_agents`
 * (crates/paths/src/paths.rs) and keeps an npx agent in `registry/npx/<id>`,
 * with the id sanitized by `sanitize_path_component`. The data directory is:
 *
 *   macOS    ~/Library/Application Support/Zed
 *   Linux    ${FLATPAK_XDG_DATA_HOME:-${XDG_DATA_HOME:-~/.local/share}}/zed
 *   Windows  %LOCALAPPDATA%\Zed
 *
 * The lowercased `zed` on Linux comes from `APP_NAME_LOWERCASE`; macOS and
 * Windows keep `Zed`.
 */
import { join, resolve } from 'node:path';

/**
 * Candidate `external_agents` directories for `platform`, in the order Zed
 * itself would consider them. Linux adds the host-visible Flatpak location
 * last, because a Flatpak Zed writes there without exporting
 * `FLATPAK_XDG_DATA_HOME` outside its sandbox. `ZED_EXTERNAL_AGENTS` pins the
 * directory instead, which is what WSL, a custom `--user-data-dir`, or a
 * remote host needs.
 */
export function zedExternalAgentsDirs({ platform, env, home }) {
  if (env.ZED_EXTERNAL_AGENTS) return [resolve(env.ZED_EXTERNAL_AGENTS)];
  switch (platform) {
    case 'win32': {
      // dirs::data_local_dir() is %LOCALAPPDATA% on Windows.
      const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
      return [join(localAppData, 'Zed', 'external_agents')];
    }
    case 'darwin':
      return [join(home, 'Library', 'Application Support', 'Zed', 'external_agents')];
    default: {
      const dirs = [];
      for (const base of [env.FLATPAK_XDG_DATA_HOME, env.XDG_DATA_HOME]) {
        if (base) dirs.push(join(base, 'zed', 'external_agents'));
      }
      dirs.push(join(home, '.local', 'share', 'zed', 'external_agents'));
      dirs.push(join(home, '.var', 'app', 'dev.zed.Zed', 'data', 'zed', 'external_agents'));
      return [...new Set(dirs)];
    }
  }
}

/**
 * Resolve the agent's npx directory: `<external_agents>/registry/npx/<agentId>`.
 *
 * `exists` lets the caller prefer a candidate that already holds an install
 * (Linux Flatpak vs. XDG) instead of Zed's compile-time first choice.
 */
export function zedAgentInstallDir({ platform, env, home, agentId = 'kimi-code', exists = () => false }) {
  const dirs = zedExternalAgentsDirs({ platform, env, home });
  const installed = dirs.find((dir) => exists(join(dir, 'registry', 'npx', agentId, 'package.json')));
  return join(installed ?? dirs[0], 'registry', 'npx', agentId);
}
