import { spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { browserUrl, parseProtocolUrl, resolveRepoToLocal } from '../cli';
import { withTempHome } from './helpers/repo';

/**
 * Smoke-tests the compiled CLI to guard against the v3.2.0 regression
 * where `npx git-history-ui` printed help and exited (because the root
 * commander program had no `.action()` once a subcommand was registered).
 *
 * We don't actually let the server bind a port — `--help` and `--version`
 * cover the no-args entry path without side effects.
 */
describe('cli', () => {
  const cliPath = path.resolve(__dirname, '..', '..', 'dist', 'cli.js');
  const built = fs.existsSync(cliPath);

  // Skip cleanly in environments where the build hasn't run (e.g. fresh
  // clone before `npm run build:backend`).
  const maybe = built ? it : it.skip;

  maybe('--version prints the package version', () => {
    const result = spawnSync(process.execPath, [cliPath, '--version'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(result.status).toBe(0);
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
    expect(result.stdout.trim()).toBe(pkg.version);
  });

  maybe('--help exits 0 and lists growth-loop subcommands', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      encoding: 'utf8',
      timeout: 10_000
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/presets/);
    expect(result.stdout).toMatch(/demo/);
    expect(result.stdout).toMatch(/protocol/);
    expect(result.stdout).toMatch(/pr-impact/);
    expect(result.stdout).toMatch(/wrapped/);
  });

  maybe('no-args invocation reaches main() (does not just print help)', () => {
    // Pick a high random port that's unlikely to collide. We don't care if
    // bind eventually succeeds — only that the CLI's `main()` ran (it logs
    // "Starting git-history-ui..." before touching the port). If the root
    // `.action()` is missing, commander prints help and exits 1 immediately
    // and that line never appears.
    const port = 40000 + Math.floor(Math.random() * 10000);
    const result = spawnSync(
      process.execPath,
      [cliPath, '--no-open', '--port', String(port), '--cwd', path.resolve(__dirname, '..', '..')],
      { encoding: 'utf8', timeout: 4_000, killSignal: 'SIGTERM' }
    );
    const out = `${result.stdout}\n${result.stderr}`;
    expect(out).toMatch(/Starting git-history-ui/);
    // And the help banner must NOT have been the only output.
    expect(out).not.toMatch(/Usage: git-history-ui \[options\] \[command\]\n\nBeautiful/);
  });

  it('parses protocol URLs and resolves nested personal repository checkouts', () => {
    withTempHome((home) => {
      const repoDir = path.join(home, 'repositories', 'personal', 'git-history-ui');
      fs.mkdirSync(repoDir, { recursive: true });
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
      spawnSync(
        'git',
        ['remote', 'add', 'origin', 'git@github.com:beingmartinbmc/git-history-ui.git'],
        {
          cwd: repoDir
        }
      );

      const parsed = parseProtocolUrl(
        'git-history-ui://open?repo=https%3A%2F%2Fgithub.com%2Fbeingmartinbmc%2Fgit-history-ui.git&at=abc1234&pr=42'
      );
      expect(parsed).toEqual({
        repo: 'https://github.com/beingmartinbmc/git-history-ui',
        at: 'abc1234',
        pr: '42'
      });
      expect(resolveRepoToLocal(parsed.repo!)).toBe(repoDir);
    });
  });

  it('puts CLI startup filters in the browser URL so the UI starts filtered', () => {
    const base = 'http://localhost:3000';
    const fresh = () => ({ path: '/', query: new URLSearchParams() });
    expect(browserUrl(base, fresh(), {})).toBe(`${base}/`);

    const url = new URL(
      browserUrl(base, fresh(), {
        file: 'src/a b.ts',
        since: '2024-01-01',
        author: 'Ada',
        at: 'abc1234'
      })
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      file: 'src/a b.ts',
      since: '2024-01-01',
      author: 'Ada',
      commit: 'abc1234'
    });

    // A protocol deep link's own params are not overridden by CLI/preset filters.
    const linked = { path: '/', query: new URLSearchParams({ author: 'Grace' }) };
    expect(
      new URL(browserUrl(base, linked, { author: 'Ada', file: 'x.ts' })).searchParams.get('author')
    ).toBe('Grace');
  });
});
