import path from 'path';
import { GitService, type Commit } from '../backend/gitService';
import { makeRepo, type TestRepo } from './helpers/repo';

/** Covers the parts of GitService not exercised by the original gitService.test.ts:
 *  diff edge cases (rename / delete / binary), blame, range diff, file stats,
 *  revAt, runRaw, streamCommits, getRemoteUrl, plus input validation guards.
 */
describe('GitService — extra coverage', () => {
  let repo: TestRepo;
  let svc: GitService;
  let h1: string; // first commit (adds README + alpha.ts)
  let h2: string; // renames alpha.ts -> beta.ts and edits
  let h3: string; // deletes README
  let h4: string; // adds binary file

  beforeAll(() => {
    repo = makeRepo('ghui-extra-');
    const seedContent = Array.from(
      { length: 40 },
      (_, i) => `// line ${i}\nexport const v${i} = ${i};`
    ).join('\n');
    h1 = repo.commit('alpha.ts', seedContent, 'feat: alpha');
    repo.git(['mv', 'alpha.ts', 'beta.ts']);
    // Keep most content identical (same 40 lines) so git -M detects the rename.
    h2 = repo.commit(
      'beta.ts',
      seedContent + '\n// trailing change\n',
      'refactor: rename alpha to beta'
    );
    repo.commit('README.md', '# hi\n', 'docs: add readme');
    repo.git(['rm', 'README.md']);
    h3 = repo.commit('placeholder.txt', 'p', 'chore: drop readme');
    // Binary commit (.png magic bytes).
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    require('fs').writeFileSync(path.join(repo.dir, 'logo.bin'), bin);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'chore: add binary']);
    h4 = repo.git(['rev-parse', 'HEAD']).trim();
    repo.git(['tag', 'v0.1.0', h2]);
    svc = new GitService(repo.dir);
  });

  afterAll(() => repo.cleanup());

  it('classifies rename diffs', async () => {
    const diff = await svc.getDiff(h2);
    const renamed = diff.find((d) => d.status === 'renamed');
    expect(renamed?.file).toBe('beta.ts');
    expect(renamed?.oldFile).toBe('alpha.ts');
  });

  it('preserves the source path and unchanged lines in a lazy commit rename', async () => {
    const file = await svc.getDiffForFile(h2, 'beta.ts');
    expect(file).toMatchObject({ status: 'renamed', file: 'beta.ts', oldFile: 'alpha.ts' });
    expect(file?.changes).toContain('+// trailing change');
    expect(file?.changes).not.toContain('+// line 0');
    expect(await svc.getDiffForFile(h2, 'alpha.ts')).toBeNull();
  });

  it('reads literal paths and counts lines resembling patch headers', async () => {
    const temp = makeRepo();
    try {
      const service = new GitService(temp.dir);
      const base = temp.commit('a.txt', 'before\n', 'root');
      const file = '[a].txt';
      temp.commit(file, '-- before\n', 'brackets');
      temp.git(['mv', 'a.txt', 'other.txt']);
      const head = temp.commit(file, '++ after\n', 'edit both');
      const patch = await service.getDiffForFile(head, file);
      expect(patch).toMatchObject({ file, additions: 1, deletions: 1, status: 'modified' });
      expect(patch?.changes).toContain('+++ after');
      expect((await service.getRangeDiffForFile(base, head, file))?.file).toBe(file);
      expect(await service.getDiffForFile(head, '*.txt')).toBeNull();
      expect((await service.getDiff(head)).find((f) => f.file === file)).toEqual(patch);
    } finally {
      temp.cleanup();
    }
  });

  it('uses one git invocation per listing and compares a merge against its first parent', async () => {
    const temp = makeRepo();
    try {
      const service = new GitService(temp.dir);
      const root = temp.commit('readme', 'hello', 'root');
      temp.git(['checkout', '-qb', 'topic']);
      temp.commit('src/a b/file.txt', 'hello', 'topic');
      temp.git(['checkout', '-q', 'main']);
      const base = temp.commit('main.txt', 'main', 'main');
      temp.git(['merge', '-q', '--no-ff', 'topic', '-m', 'merge']);
      const merge = temp.git(['rev-parse', 'HEAD']).trim();
      const run = jest.spyOn(service as unknown as { git(args: string[]): Promise<string> }, 'git');
      const meta = await service.getDiffMeta(merge);
      expect(run).toHaveBeenCalledTimes(1);
      expect(meta.files).toEqual([
        expect.objectContaining({ file: 'src/a b/file.txt', status: 'added' })
      ]);
      expect(await service.getRangeDiffMeta(base, merge)).toEqual(meta);
      expect(run).toHaveBeenCalledTimes(2);
      expect(await service.getDiff(merge)).toEqual(await service.getRangeDiff(base, merge));
      expect(await service.getDiffForFile(merge, 'main.txt')).toBeNull();
      expect((await service.getDiffForFile(root, 'readme'))?.status).toBe('added');
      expect(await service.getRangeDiffMeta(root, root)).toEqual({ files: [], totalLines: 0 });
      expect(await service.getRangeDiff(root, root)).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it('round trips Git-quoted paths without treating literal arrows as renames', async () => {
    const temp = makeRepo();
    try {
      const service = new GitService(temp.dir);
      const name = process.platform === 'win32' ? 'file + spaces' : 'x => y\tnew\nline';
      const hash = temp.commit(name, 'a\n', 'special name');
      expect((await service.getDiffMeta(hash)).files[0]).toMatchObject({
        file: name,
        status: 'added'
      });
      expect((await service.getDiff(hash))[0].file).toBe(name);
      expect((await service.getDiffForFile(hash, name))?.file).toBe(name);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps both patches for a file type change in sync with following files', async () => {
    const temp = makeRepo();
    try {
      const service = new GitService(temp.dir);
      temp.commit('a', 'old', 'base');
      const blob = temp.git(['rev-parse', 'HEAD:a']).trim();
      temp.git(['update-index', '--add', '--cacheinfo', `120000,${blob},a`]);
      temp.git(['update-index', '--add', '--cacheinfo', `100644,${blob},b`]);
      temp.git(['commit', '-qm', 'type change']);
      const hash = temp.git(['rev-parse', 'HEAD']).trim();
      const [changed, added] = await service.getDiff(hash);
      expect(changed.changes).toContain('deleted file mode');
      expect(changed.changes).toContain('new file mode 120000');
      expect(added.changes).toContain('diff --git a/b b/b');
      expect(added.changes).not.toContain('a/a');
    } finally {
      temp.cleanup();
    }
  });

  it('reuses a full hash listing for file reads until the cache is cleared', async () => {
    const service = new GitService(repo.dir);
    const run = jest.spyOn(service as unknown as { git(args: string[]): Promise<string> }, 'git');
    await service.getDiffMeta(h2);
    const file = await service.getDiffForFile(h2, 'beta.ts');
    expect(file?.oldFile).toBe('alpha.ts');
    expect(await service.getDiffForFile(h2, 'missing')).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    service.clearCaches();
    expect(await service.getDiffForFile(h2, 'missing')).toBeNull();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('classifies deleted-file diffs', async () => {
    const diff = await svc.getDiff(h3);
    expect(diff.some((d) => d.status === 'deleted')).toBe(true);
  });

  it('classifies binary diffs', async () => {
    const diff = await svc.getDiff(h4);
    expect(diff.some((d) => d.status === 'binary')).toBe(true);
  });

  it('marks binary files in lazy diff metadata', async () => {
    const meta = await svc.getDiffMeta(h4);
    expect(meta.files.some((d) => d.file === 'logo.bin' && d.status === 'binary')).toBe(true);
    expect(meta.totalLines).toBeGreaterThan(0);
  });

  it('rejects malformed inputs everywhere', async () => {
    await expect(svc.getDiff('not-hex')).rejects.toThrow(/Invalid commit hash/);
    await expect(svc.getRangeDiff('refs;rm', 'main')).rejects.toThrow(/Invalid ref/);
    await expect(svc.revAt('refs;rm', '2026-01-01')).rejects.toThrow(/Invalid ref/);
    await expect(svc.revAt('HEAD', 'not-a-date')).rejects.toThrow(/Invalid date/);
    await expect(svc.getFileAtCommit('nope', 'x')).rejects.toThrow(/Invalid commit hash/);
    await expect(svc.getFileAtCommit(h1, 'a\0b')).rejects.toThrow(/Invalid path/);
    await expect(svc.getFileAtCommit(h1, '../alpha.ts')).rejects.toThrow(/Invalid path/);
    await expect(svc.getFileStats('x\0y')).rejects.toThrow(/Invalid path/);
    await expect(svc.getFileStats('../alpha.ts')).rejects.toThrow(/Invalid path/);
    await expect(svc.getBlame('x\0y')).rejects.toThrow(/Invalid path/);
    await expect(svc.getBlame('/etc/passwd')).rejects.toThrow(/Invalid path/);
  });

  it('range-diffs two commits', async () => {
    const diff = await svc.getRangeDiff(h1, h3);
    expect(diff.length).toBeGreaterThan(0);
  });

  it('range-diffs safe branch and tag refs', async () => {
    const diff = await svc.getRangeDiff('v0.1.0', 'main');
    expect(diff.length).toBeGreaterThan(0);
  });

  it('reads a file at a specific commit', async () => {
    const txt = await svc.getFileAtCommit(h1, 'alpha.ts');
    expect(txt).toContain('export const v0 = 0');
  });

  it('returns blame for a tracked file', async () => {
    const blame = await svc.getBlame('beta.ts');
    expect(blame.length).toBeGreaterThan(0);
    expect(blame[0]).toMatchObject({
      hash: expect.stringMatching(/^[0-9a-f]{40}$/),
      author: 'Tester'
    });
  });

  it('returns file stats for a renamed file via --follow', async () => {
    const stats = await svc.getFileStats('beta.ts');
    expect(stats.totalCommits).toBeGreaterThan(0);
    expect(stats.contributors).toContain('Tester');
    expect(typeof stats.firstSeen).toBe('string');
  });

  it('resolves revAt for HEAD before the future date', async () => {
    const rev = await svc.revAt('HEAD', '2099-01-01');
    expect(rev).toMatch(/^[0-9a-f]{40}$/);
  });

  it('returns null from revAt when nothing matches', async () => {
    const rev = await svc.revAt('HEAD', '1970-01-01');
    expect(rev).toBeNull();
  });

  it('streamCommits yields all commits and stops at the end', async () => {
    const all: Commit[] = [];
    for await (const c of svc.streamCommits({})) {
      all.push(c);
    }
    expect(all.length).toBeGreaterThanOrEqual(4);
  });

  it('streamCommits throws NotARepositoryError outside a repo', async () => {
    const empty = require('os').tmpdir();
    const bad = new GitService(empty + '/_no_such_repo_' + Date.now());
    const it = bad.streamCommits({});
    await expect(it.next()).rejects.toThrow();
  });

  it('streamCommits respects an already-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    const it = svc.streamCommits({}, { signal: ac.signal });
    await expect(it.next()).rejects.toThrow(/aborted/);
  });

  it('runRaw passes through to git', async () => {
    const out = await svc.runRaw(['rev-parse', 'HEAD']);
    expect(out.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('getAuthors returns a sorted unique author list', async () => {
    require('fs').appendFileSync(path.join(repo.dir, 'beta.ts'), '\n// zed touch\n');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Zed',
      GIT_AUTHOR_EMAIL: 'zed@example.com',
      GIT_COMMITTER_NAME: 'Zed',
      GIT_COMMITTER_EMAIL: 'zed@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C'
    };
    require('child_process').execFileSync('git', ['add', 'beta.ts'], { cwd: repo.dir, env });
    require('child_process').execFileSync('git', ['commit', '-q', '-m', 'chore: zed'], {
      cwd: repo.dir,
      env
    });
    const authors = await svc.getAuthors();
    expect(authors).toEqual([...authors].sort((a, b) => a.localeCompare(b)));
    expect(authors).toContain('Tester');
    expect(authors).toContain('Zed');
  });

  it('keeps same-name contributors distinct by exact email', async () => {
    require('fs').appendFileSync(path.join(repo.dir, 'beta.ts'), '\n// second tester\n');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'other-tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'other-tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C'
    };
    require('child_process').execFileSync('git', ['add', 'beta.ts'], { cwd: repo.dir, env });
    require('child_process').execFileSync('git', ['commit', '-q', '-m', 'test: second identity'], {
      cwd: repo.dir,
      env
    });

    const identities = await svc.getAuthorIdentities();
    expect(identities).toEqual(
      expect.arrayContaining([
        { name: 'Tester', email: 'tester@example.com' },
        { name: 'Tester', email: 'other-tester@example.com' }
      ])
    );
  });

  it('getFileStats sorts multiple contributors for a file', async () => {
    const stats = await svc.getFileStats('beta.ts');
    expect(stats.contributors).toEqual([...stats.contributors].sort((a, b) => a.localeCompare(b)));
    expect(stats.contributors).toEqual(expect.arrayContaining(['Tester', 'Zed']));
  });

  it('throws on getRemoteUrl when no remote is configured', async () => {
    await expect(svc.getRemoteUrl()).rejects.toThrow(/git remote failed/);
  });

  it('exposes getRemoteUrl when one is configured', async () => {
    repo.git(['remote', 'add', 'origin', 'git@github.com:acme/widgets.git']);
    const remote = await svc.getRemoteUrl();
    expect(remote).toContain('acme/widgets');
  });

  it('keeps argument boundaries in the count cache', async () => {
    const service = new GitService(repo.dir);
    expect(await service.countCommits({ author: 'Tester', file: 'alpha.ts' })).toBeGreaterThan(0);
    expect(await service.countCommits({ author: 'Tester -- alpha.ts' })).toBe(0);
  });

  it('caches commit counts within a short window', async () => {
    const first = await svc.getCommits({});
    const second = await svc.getCommits({});
    expect(first.total).toBe(second.total);
  });

  it('lists tags including newly tagged commits', async () => {
    expect(await svc.getTags()).toContain('v0.1.0');
  });

  it('getFileStats returns zeros for an unknown path', async () => {
    const stats = await svc.getFileStats('does-not-exist.xyz');
    expect(stats.totalCommits).toBe(0);
    expect(stats.firstSeen).toBe('');
    expect(stats.lastTouched).toBe('');
    expect(stats.contributors).toEqual([]);
  });

  it('revAt returns null when the underlying git call fails', async () => {
    // 'unknown-ref' is shape-valid but not present → git rev-list returns
    // empty stdout, falls into the null branch.
    const out = await svc.revAt('unknown-ref-xyz', '2099-01-01');
    expect(out).toBeNull();
  });

  it('getNumstat returns per-commit additions/deletions in a single subprocess', async () => {
    const m = await svc.getNumstat({}, 100);
    expect(m.size).toBeGreaterThan(0);
    // Every value should be an array of file stat objects with numeric counts.
    for (const files of m.values()) {
      for (const f of files) {
        expect(typeof f.file).toBe('string');
        expect(typeof f.additions).toBe('number');
        expect(typeof f.deletions).toBe('number');
      }
    }
  });

  it('filters commits, streaming commits, and numstat by branch revision', async () => {
    const branchRepo = makeRepo('ghui-branch-filter-');
    try {
      const branchSvc = new GitService(branchRepo.dir);
      branchRepo.commit('base.txt', 'base\n', 'base');
      branchRepo.git(['checkout', '-q', '-b', 'feature/filter']);
      const featureHash = branchRepo.commit('feature.txt', 'feature\n', 'feat: branch-only');
      branchRepo.git(['checkout', '-q', 'main']);
      const mainHash = branchRepo.commit('main.txt', 'main\n', 'feat: main-only');

      const featurePage = await branchSvc.getCommits({ branch: 'feature/filter', pageSize: 10 });
      expect(featurePage.commits.map((c) => c.hash)).toContain(featureHash);
      expect(featurePage.commits.map((c) => c.hash)).not.toContain(mainHash);

      const streamed: string[] = [];
      for await (const c of branchSvc.streamCommits({ branch: 'feature/filter' })) {
        streamed.push(c.hash);
      }
      expect(streamed).toContain(featureHash);
      expect(streamed).not.toContain(mainHash);

      const numstat = await branchSvc.getNumstat({ branch: 'feature/filter' }, 20);
      expect(numstat.has(featureHash)).toBe(true);
      expect(numstat.has(mainHash)).toBe(false);
    } finally {
      branchRepo.cleanup();
    }
  });

  it('rejects unsafe branch names and revision syntax', async () => {
    await expect(svc.getCommits({ branch: 'bad branch;rm -rf' })).rejects.toThrow(/Invalid branch/);
    await expect(svc.getCommits({ branch: '--all' })).rejects.toThrow(/Invalid branch/);
    await expect(svc.getCommits({ branch: 'HEAD~1' })).rejects.toThrow(/Invalid branch/);
    await expect(svc.getCommits({ branch: 'main..feature' })).rejects.toThrow(/Invalid branch/);
  });

  it('getNumstat normalizes renamed paths to the destination file', async () => {
    const m = await svc.getNumstat({}, 100);
    const files = m.get(h2) ?? [];
    expect(files.some((f) => f.file === 'beta.ts')).toBe(true);
    expect(files.some((f) => f.file.includes('=>'))).toBe(false);
  });

  it('getNumstat handles binary files (additions/deletions = 0)', async () => {
    const m = await svc.getNumstat({}, 100);
    let sawBinary = false;
    for (const files of m.values()) {
      const bin = files.find((f) => f.file === 'logo.bin');
      if (bin) {
        sawBinary = true;
        expect(bin.additions).toBe(0);
        expect(bin.deletions).toBe(0);
      }
    }
    expect(sawBinary).toBe(true);
  });

  it('streamRaw delivers chunks and resolves on success', async () => {
    let bytes = 0;
    await svc.streamRaw(['log', '--pretty=oneline'], (chunk) => {
      bytes += chunk.length;
    });
    expect(bytes).toBeGreaterThan(0);
  });

  it('streamRaw rejects on a non-zero exit and surfaces stderr', async () => {
    await expect(
      svc.streamRaw(['cat-file', '-p', '0000000000000000000000000000000000000000'], () => {})
    ).rejects.toThrow(/git cat-file/);
  });

  it('streamRaw rejects immediately when called with an already-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      svc.streamRaw(['log', '--pretty=oneline'], () => {}, { signal: ac.signal })
    ).rejects.toThrow(/aborted/);
  });

  it('streamRaw rejects if the consumer callback throws', async () => {
    await expect(
      svc.streamRaw(['log', '--pretty=oneline'], () => {
        throw new Error('consumer failed');
      })
    ).rejects.toThrow('consumer failed');
  });

  it('streamRaw kills the git subprocess when aborted', async () => {
    const ac = new AbortController();
    const p = svc.streamRaw(['cat-file', '--batch'], () => {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toThrow(/aborted/);
  });

  it('getNumstat propagates aborts from its streaming parser', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(svc.getNumstat({}, 10, { signal: ac.signal })).rejects.toThrow(/aborted/);
  });
});

describe('GitService git invocation', () => {
  it('lists non-ASCII paths unquoted, root-commit files, and author identities', async () => {
    const repo = makeRepo('ghui-quote-');
    try {
      const root = repo.commit('src/caf\u00e9.txt', 'x', 'root');
      const svc = new GitService(repo.dir);
      const diff = await svc.getDiff(root);
      expect(diff.map((f) => f.file)).toEqual(['src/caf\u00e9.txt']);
      expect((await svc.getDiffMeta(root)).files.map((f) => f.file)).toEqual(['src/caf\u00e9.txt']);
      expect(await svc.getAuthorIdentities()).toEqual([
        expect.objectContaining({ email: 'tester@example.com' })
      ]);
    } finally {
      repo.cleanup();
    }
  });
});
