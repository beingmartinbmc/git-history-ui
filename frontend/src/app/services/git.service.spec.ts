import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { GitService } from './git.service';

describe('GitService', () => {
  let service: GitService;
  let http: HttpTestingController;
  let originalEventSource: typeof EventSource;

  beforeEach(() => {
    originalEventSource = window.EventSource;
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(GitService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: originalEventSource,
    });
  });

  it('expires moving HEAD and branch ranges but reuses immutable pairs', fakeAsync(() => {
    const from = 'a'.repeat(40);
    const targets = ['HEAD', 'topic', 'b'.repeat(40)];
    const load = (to: string) => service.getRangeDiffFiles(from, to).subscribe();
    const respond = (to: string) =>
      http
        .expectOne((r) => r.params.get('to') === to)
        .flush({ files: [], totalLines: 0, isLarge: false });
    targets.forEach(load);
    targets.forEach(respond);
    tick(16000);
    targets.forEach(load);
    respond('HEAD');
    respond('topic');
  }));

  it('loads repository identity and portable report contracts', () => {
    service.getRepository().subscribe();
    http.expectOne('/api/repository').flush({
      name: 'widgets',
      remoteUrl: 'https://github.com/acme/widgets',
      webUrl: 'https://github.com/acme/widgets',
      currentBranch: 'main',
      defaultBranch: 'main',
      currentAuthor: { name: 'Ada', email: 'ada@example.com' },
    });
    service.getAuthorIdentities().subscribe();
    http.expectOne('/api/authors/details').flush([{ name: 'Ada', email: 'ada@example.com' }]);

    service.getCommitReportMarkdown('abcdef1').subscribe();
    const report = http.expectOne('/api/report/abcdef1?format=markdown');
    expect(report.request.responseType).toBe('text');
    report.flush('# report');
  });

  it('posts view state for backend-generated portable links', () => {
    service.createPortableLink({ view: 'compare', from: 'main', to: 'next' }).subscribe();
    const request = http.expectOne('/api/share');
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      viewState: { view: 'compare', from: 'main', to: 'next' },
    });
    request.flush({
      url: 'git-history-ui://open?v=1&repo=https%3A%2F%2Fgithub.com%2Fa%2Fb&view=compare',
      expiresAt: null,
      mode: 'portable',
    });
  });

  it('sends branch filters with grouped commit requests', () => {
    service
      .getGroups({
        since: '2026-01-01',
        until: '2026-02-01',
        author: 'Ada',
        branch: 'feature/ui-refresh',
      })
      .subscribe();

    const request = http.expectOne((candidate) => candidate.url === '/api/groups');
    expect(request.request.params.get('since')).toBe('2026-01-01');
    expect(request.request.params.get('until')).toBe('2026-02-01');
    expect(request.request.params.get('author')).toBe('Ada');
    expect(request.request.params.get('branch')).toBe('feature/ui-refresh');
    request.flush([]);
  });

  it('preserves natural-language search query construction', () => {
    service
      .naturalLanguage('login bug', {
        page: 2,
        pageSize: 25,
        author: 'Ada',
        branch: 'main',
        file: 'src/app.ts',
      })
      .subscribe();

    const request = http.expectOne((candidate) => candidate.url === '/api/search');
    expect(request.request.params.get('q')).toBe('login bug');
    expect(request.request.params.get('page')).toBe('2');
    expect(request.request.params.get('pageSize')).toBe('25');
    expect(request.request.params.get('author')).toBe('Ada');
    expect(request.request.params.get('branch')).toBe('main');
    expect(request.request.params.get('file')).toBe('src/app.ts');
    request.flush({
      commits: [],
      total: 0,
      page: 2,
      pageSize: 25,
      totalPages: 0,
      hasNext: false,
      hasPrevious: true,
      parsedQuery: { rawQuery: 'login bug', keywords: [], expandedKeywords: [] },
      usedLlm: false,
      llmProvider: 'heuristic',
    });
  });

  it('preserves snapshot and timeline range requests', () => {
    service.getSnapshot('2026-01-01T00:00:00.000Z').subscribe();
    const snapshot = http.expectOne('/api/snapshot?at=2026-01-01T00:00:00.000Z');
    expect(snapshot.request.params.get('at')).toBe('2026-01-01T00:00:00.000Z');
    snapshot.flush({ at: '2026-01-01T00:00:00.000Z', ref: null, branches: {}, tags: {} });

    service.getTimelineRangeDiff('old-ref', 'HEAD').subscribe();
    const range = http.expectOne('/api/diff?from=old-ref&to=HEAD');
    expect(range.request.params.get('from')).toBe('old-ref');
    expect(range.request.params.get('to')).toBe('HEAD');
    range.flush([]);
  });

  it('requests lazy range diffs: cached file list, uncached single file', () => {
    const sha = 'a'.repeat(40);
    service.getRangeDiffFiles(sha, 'HEAD').subscribe();
    service.getRangeDiffFiles(sha, 'HEAD').subscribe();
    const list = http.expectOne(`/api/range-diff/files?from=${sha}&to=HEAD`);
    list.flush({ files: [], totalLines: 0, isLarge: false });

    service.getRangeDiffFile(sha, 'HEAD', 'src/a b.ts').subscribe();
    const file = http.expectOne((r) => r.url === '/api/range-diff/file');
    expect(file.request.params.get('path')).toBe('src/a b.ts');
    expect(file.request.params.get('from')).toBe(sha);
    file.flush({ file: 'src/a b.ts', status: 'modified', additions: 0, deletions: 0, changes: '' });
  });

  it('surfaces server-sent stream error messages', fakeAsync(() => {
    const source = installMockEventSource();
    let error: unknown;

    service.streamCommits().subscribe({
      error: (err) => {
        error = err;
      },
    });

    source.dispatch(
      'error',
      new MessageEvent('error', {
        data: JSON.stringify({ message: 'Not a git repository' }),
      }),
    );
    http.expectOne('/api/commits').flush(
      { error: 'Not a git repository' },
      {
        status: 500,
        statusText: 'Server Error',
      },
    );
    tick();

    expect(error).toEqual(jasmine.any(Error));
    expect((error as Error).message).toBe('Not a git repository');
    expect(source.closed).toBeTrue();
  }));

  it('falls back to the JSON commits endpoint when the stream fails', fakeAsync(() => {
    const source = installMockEventSource();
    let total = 0;
    let completed = false;

    service.streamCommits({ pageSize: 25 }).subscribe({
      next: (resp) => {
        total = resp.total;
      },
      complete: () => {
        completed = true;
      },
    });

    source.dispatch('error', new Event('error'));
    http.expectOne('/api/commits?pageSize=25').flush({
      commits: [],
      total: 7,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      hasNext: false,
      hasPrevious: false,
    });
    tick();

    expect(total).toBe(7);
    expect(completed).toBeTrue();
    expect(source.closed).toBeTrue();
  }));

  it('caps streamed commits at requested page size and uses done metadata', fakeAsync(() => {
    const source = installMockEventSource();
    let latestTotal = 0;
    let latestCount = 0;
    let hasNext = false;
    let completed = false;

    service.streamCommits({ pageSize: 2 }).subscribe({
      next: (resp) => {
        latestTotal = resp.total;
        latestCount = resp.commits.length;
        hasNext = resp.hasNext;
      },
      complete: () => {
        completed = true;
      },
    });

    for (let i = 0; i < 5; i++) {
      source.dispatch(
        'commit',
        new MessageEvent('commit', {
          data: JSON.stringify({
            hash: `h${i}`,
            shortHash: `h${i}`,
            author: 'a',
            authorEmail: 'a@x',
            date: '',
            message: '',
            subject: '',
            body: '',
            parents: [],
            branches: [],
            tags: [],
            isMerge: false,
          }),
        }),
      );
    }
    source.dispatch(
      'done',
      new MessageEvent('done', {
        data: JSON.stringify({
          total: 5,
          page: 1,
          pageSize: 2,
          totalPages: 3,
          hasNext: true,
          hasPrevious: false,
        }),
      }),
    );
    tick(140);

    expect(latestCount).toBe(2);
    expect(latestTotal).toBe(5);
    expect(hasNext).toBeTrue();
    expect(completed).toBeTrue();
    expect(source.closed).toBeTrue();
  }));

  it('closes on done and ignores the trailing error without a JSON fallback', fakeAsync(() => {
    const source = installMockEventSource();
    service.streamCommits({ pageSize: 2 }).subscribe();

    source.dispatch('done', new MessageEvent('done', { data: JSON.stringify({ total: 0 }) }));
    expect(source.closed).toBeTrue();
    source.dispatch('error', new Event('error'));
    tick(140);

    http.expectNone((req) => req.url === '/api/commits');
  }));

  it('invalidate clears every cache, not just the main one', () => {
    service.getGroups().subscribe();
    http.expectOne('/api/groups').flush([]);
    service.getGroups().subscribe();
    http.expectNone('/api/groups');

    service.invalidate();
    service.getGroups().subscribe();
    http.expectOne('/api/groups').flush([]);
    expect().nothing();
  });

  it('requests rename-aware file history by page and caches repeat calls', () => {
    const body = { commits: [], page: 2, pageSize: 100, hasNext: false, hasPrevious: true };
    service.getFileHistory('src/a b.ts', 2, 100).subscribe();
    service.getFileHistory('src/a b.ts', 2, 100).subscribe();
    const req = http.expectOne((r) => r.url === '/api/file-history');
    expect(req.request.params.get('file')).toBe('src/a b.ts');
    expect(req.request.params.get('page')).toBe('2');
    expect(req.request.params.get('pageSize')).toBe('100');
    req.flush(body);

    service.getFileHistory('src/a b.ts').subscribe();
    const first = http.expectOne((r) => r.url === '/api/file-history');
    expect(first.request.params.get('page')).toBe('1');
    expect(first.request.params.get('pageSize')).toBe('100');
    first.flush(body);
  });

  it('lists checkouts uncached and opens one with a body-less POST', () => {
    service.getCheckouts().subscribe();
    service.getCheckouts().subscribe();
    const lists = http.match('/api/checkouts');
    expect(lists.length).toBe(2);
    lists.forEach((r) => r.flush({ current: 'a', checkouts: [] }));

    service.openCheckout('id/with space').subscribe((r) => expect(r.url).toBe('http://x:1'));
    const open = http.expectOne('/api/checkouts/id%2Fwith%20space/open');
    expect(open.request.method).toBe('POST');
    expect(open.request.body).toBeNull();
    open.flush({ url: 'http://x:1' });
  });

  function installMockEventSource(): MockEventSource {
    let instance: MockEventSource | null = null;
    class MockEventSourceCtor extends MockEventSource {
      constructor(url: string) {
        super(url);
        instance = this;
      }
    }
    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: MockEventSourceCtor,
    });
    return {
      get url() {
        return instance?.url ?? '';
      },
      get closed() {
        return instance?.closed ?? false;
      },
      dispatch(type: string, event: Event) {
        instance?.dispatch(type, event);
      },
    } as MockEventSource;
  }
});

class MockEventSource {
  readonly listeners = new Map<string, Array<(event: Event) => void>>();
  closed = false;

  constructor(readonly url: string = '') {}

  addEventListener(type: string, listener: (event: Event) => void) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close() {
    this.closed = true;
  }

  dispatch(type: string, event: Event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}
