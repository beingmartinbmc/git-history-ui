import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { DiffFile, DiffFileMeta, DiffFilesResponse } from '../../models/git.models';
import { GitService } from '../../services/git.service';
import { UiStateService } from '../../services/ui-state.service';
import { BranchCompareComponent } from './branch-compare.component';

describe('BranchCompareComponent', () => {
  let fixture: ComponentFixture<BranchCompareComponent>;
  let component: BranchCompareComponent;
  let git: {
    getBranches: jasmine.Spy;
    getTags: jasmine.Spy;
    getRangeDiffFiles: jasmine.Spy;
    getRangeDiffFile: jasmine.Spy;
    createPortableLink: jasmine.Spy;
    getRangeReportMarkdown: jasmine.Spy;
  };
  let state: UiStateService;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    git = {
      getBranches: jasmine.createSpy('getBranches').and.returnValue(of(['main'])),
      getTags: jasmine.createSpy('getTags').and.returnValue(of(['v1.0.0'])),
      getRangeDiffFiles: jasmine.createSpy('getRangeDiffFiles').and.returnValue(of(listing())),
      getRangeDiffFile: jasmine
        .createSpy('getRangeDiffFile')
        .and.callFake((_from: string, _to: string, path: string) => of(diff(path))),
      createPortableLink: jasmine
        .createSpy('createPortableLink')
        .and.returnValue(of({ url: 'git-history-ui://open', expiresAt: null, mode: 'portable' })),
      getRangeReportMarkdown: jasmine
        .createSpy('getRangeReportMarkdown')
        .and.returnValue(of('# report')),
    };
    params = new BehaviorSubject(convertToParamMap({}));

    await TestBed.configureTestingModule({
      imports: [BranchCompareComponent],
      providers: [
        { provide: GitService, useValue: git },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: params.asObservable(),
            snapshot: { queryParamMap: params.value },
          },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(BranchCompareComponent);
    component = fixture.componentInstance;
    state = TestBed.inject(UiStateService);
  });

  it('loads available refs on direct visits and swaps both sides', () => {
    expect(state.branches()).toEqual(['main']);
    expect(state.tags()).toEqual(['v1.0.0']);
    component.fromRef = 'main';
    component.toRef = 'v1.0.0';
    component.swap();
    expect(git.getRangeDiffFiles).toHaveBeenCalledOnceWith('v1.0.0', 'main');
    expect(component.files()).toEqual([]);
    expect(component.error()).toBeNull();
  });

  it('filters both rename paths and sorts churn without mutating the list or loading patches', () => {
    const data = listing('a.ts', 'new/b.ts', 'c.ts');
    data.files[1].oldFile = 'old/file.ts';
    data.files[1].deletions = 7;
    data.files[2].additions = 5;
    git.getRangeDiffFiles.and.returnValue(of(data));
    params.next(convertToParamMap({ from: 'main', to: 'HEAD' }));
    component.sort.set('churn');
    expect(component.visibleFiles().map((f) => f.file)).toEqual(['new/b.ts', 'c.ts', 'a.ts']);
    expect(component.files()[0].file).toBe('a.ts');
    component.filter.set(' OLD/ ');
    expect(component.visibleFiles()).toEqual([data.files[1]]);
    component.filter.set('missing');
    expect(component.visibleFiles()).toEqual([]);
    expect(component.totalAdditions()).toBe(7);
    expect(component.totalDeletions()).toBe(7);
    expect(git.getRangeDiffFile).toHaveBeenCalledTimes(1);
  });

  it('ignores URL echoes during loading and restores another file in the same range', () => {
    const pending = new Subject<DiffFilesResponse>();
    git.getRangeDiffFiles.and.returnValue(pending);
    component.fromRef = 'main';
    component.toRef = 'HEAD';
    component.compare();
    params.next(convertToParamMap({ from: 'main', to: 'HEAD' }));
    pending.next(listing('a', 'b'));
    params.next(convertToParamMap({ from: 'main', to: 'HEAD', activeFile: 'b' }));
    component.openFile(component.files()[1]);
    expect(component.activePath()).toBe('b');
    expect(git.getRangeDiffFiles).toHaveBeenCalledTimes(1);
    expect(git.getRangeDiffFile).toHaveBeenCalledTimes(2);
    component.openFile(component.files()[0]);
    expect(TestBed.inject(Router).navigate).toHaveBeenCalledWith(
      [],
      jasmine.objectContaining({ queryParams: { activeFile: 'a' } }),
    );
  });

  it('clears old patches and totals when a comparison fails and retries the new range', () => {
    git.getRangeDiffFiles.and.returnValues(
      of(listing('a')),
      throwError(() => new Error('failed')),
      of(listing('b')),
    );
    params.next(convertToParamMap({ from: 'main', to: 'HEAD' }));
    component.toRef = 'topic';
    component.compare();
    expect(component.error()).toBeTruthy();
    expect(component.activeFile()).toBeNull();
    expect(component.files()).toEqual([]);
    expect(component.totalAdditions()).toBe(0);
    component.downloadReport();
    expect(git.getRangeReportMarkdown).not.toHaveBeenCalled();
    component.retry();
    expect(component.error()).toBeNull();
    expect(component.activePath()).toBe('b');
  });

  it('binds report and link actions to the displayed range and surfaces errors', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a')));
    params.next(convertToParamMap({ from: 'main', to: 'HEAD' }));
    component.toRef = 'edited';
    git.getRangeReportMarkdown.and.returnValue(throwError(() => new Error()));
    component.copyMarkdownReport();
    expect(git.getRangeReportMarkdown).toHaveBeenCalledWith('main', 'HEAD');
    expect(component.notice()).toContain('report');
    git.createPortableLink.and.returnValue(throwError(() => new Error()));
    component.copyPortableLink();
    expect(git.createPortableLink).toHaveBeenCalledWith({
      view: 'compare',
      from: 'main',
      to: 'HEAD',
      activeFile: 'a',
    });
    expect(component.notice()).toContain('link');
  });

  it('can retry a failed patch without loading the list again', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a')));
    git.getRangeDiffFile.and.returnValues(
      throwError(() => new Error()),
      of(diff('a')),
    );
    params.next(convertToParamMap({ from: 'main', to: 'HEAD' }));
    expect(component.fileError()).toBeTruthy();
    component.retryFile();
    expect(component.fileError()).toBeNull();
    expect(component.activeFile()?.file).toBe('a');
    expect(git.getRangeDiffFiles).toHaveBeenCalledTimes(1);
  });

  it('compares branch and tag refs without pre-resolving them to hashes', () => {
    fixture.detectChanges();
    const selectors = fixture.nativeElement.querySelectorAll(
      'select',
    ) as NodeListOf<HTMLSelectElement>;
    expect(selectors[0].getAttribute('aria-label')).toBe('Base ref');
    expect(selectors[1].getAttribute('aria-label')).toBe('Head ref');

    component.fromRef = 'v1.0.0';
    component.toRef = 'main';

    component.compare();

    expect(git.getRangeDiffFiles).toHaveBeenCalledWith('v1.0.0', 'main');
    expect(component.compared()).toBeTrue();
  });

  it('ignores a superseded comparison response', () => {
    const first = new Subject<DiffFilesResponse>();
    const second = new Subject<DiffFilesResponse>();
    git.getRangeDiffFiles.and.returnValues(first.asObservable(), second.asObservable());

    component.fromRef = 'main';
    component.toRef = 'feature/old';
    component.compare();
    component.toRef = 'feature/new';
    component.compare();

    first.next(listing('stale.ts'));
    expect(component.files()).toEqual([]);

    second.next(listing('fresh.ts'));
    expect(component.files().map((file) => file.file)).toEqual(['fresh.ts']);
  });

  it('restores from/to deep-link state and automatically compares', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a.ts', 'b.ts')));
    params.next(convertToParamMap({ from: 'release/1.x', to: 'main', activeFile: 'b.ts' }));

    expect(component.fromRef).toBe('release/1.x');
    expect(component.toRef).toBe('main');
    expect(git.getRangeDiffFiles).toHaveBeenCalledWith('release/1.x', 'main');
    expect(component.compared()).toBeTrue();
    expect(component.activePath()).toBe('b.ts');
    expect(component.activeFile()?.file).toBe('b.ts');
    expect(git.getRangeDiffFile).toHaveBeenCalledOnceWith('release/1.x', 'main', 'b.ts');
  });

  it('lists files without patches and fetches only the selected file body', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a.ts', 'b.ts', 'c.ts')));
    component.fromRef = 'main';
    component.toRef = 'feature';

    component.compare();

    expect(component.files().map((f) => f.file)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(git.getRangeDiffFile).toHaveBeenCalledOnceWith('main', 'feature', 'a.ts');

    component.selectFile(component.files()[2]);

    expect(git.getRangeDiffFile).toHaveBeenCalledTimes(2);
    expect(git.getRangeDiffFile).toHaveBeenCalledWith('main', 'feature', 'c.ts');
    expect(component.activeFile()?.file).toBe('c.ts');
    expect(component.totalAdditions()).toBe(3);
  });

  it('ignores a superseded file body response', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a.ts', 'b.ts')));
    const slow = new Subject<DiffFile>();
    git.getRangeDiffFile.and.returnValues(slow.asObservable(), of(diff('b.ts')));
    component.fromRef = 'main';
    component.toRef = 'feature';
    component.compare();

    component.selectFile(component.files()[1]);
    slow.next(diff('a.ts'));

    expect(component.activeFile()?.file).toBe('b.ts');
    expect(component.loadingFile()).toBeFalse();
  });

  it('shows an error and no stale patch when a file body fails to load', () => {
    git.getRangeDiffFiles.and.returnValue(of(listing('a.ts', 'b.ts')));
    component.fromRef = 'main';
    component.toRef = 'feature';
    component.compare();

    git.getRangeDiffFile.and.returnValue(
      throwError(() => ({ error: { error: 'File not in range' } })),
    );
    component.selectFile(component.files()[1]);

    expect(component.activeFile()).toBeNull();
    expect(component.fileError()).toBe('File not in range');
    expect(component.loadingFile()).toBeFalse();
  });
});

function meta(file: string): DiffFileMeta {
  return { file, status: 'modified', additions: 1, deletions: 0 };
}

function listing(...files: string[]): DiffFilesResponse {
  return { files: files.map(meta), totalLines: files.length, isLarge: false };
}

function diff(file: string): DiffFile {
  return { ...meta(file), changes: '@@ -1 +1 @@\n-old\n+new' };
}
