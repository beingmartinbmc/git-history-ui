import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { BlameLine } from '../../models/git.models';
import { GitService } from '../../services/git.service';
import { BlameComponent } from './blame.component';

describe('Blame', () => {
  const getBlame = jasmine.createSpy('getBlame');
  const row = {
    hash: 'abcdef1234',
    author: 'Ada',
    date: '2026-01-02T00:00:00Z',
    content: '<code>',
    line: 1,
  };
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [BlameComponent],
      providers: [{ provide: GitService, useValue: { getBlame } }],
    });
  });

  it('groups consecutive authorship blocks, escapes code and selects the full hash', () => {
    getBlame.and.returnValue(of([row, { ...row, line: 2 }, { ...row, line: 3, hash: 'bbb' }]));
    const fixture = TestBed.createComponent(BlameComponent);
    const view = fixture.componentInstance;
    view.onCommitClick = jasmine.createSpy('select');
    view.file = 'demo.ts';
    fixture.detectChanges();
    expect(view.rows().map((r) => r.isFirstOfBlock)).toEqual([true, false, true]);
    expect(fixture.nativeElement.querySelector('.code').textContent).toBe('<code>');
    expect(fixture.nativeElement.querySelector('.date').textContent.trim()).toBe('2026-01-02');
    fixture.nativeElement.querySelector('.hash').click();
    expect(view.onCommitClick).toHaveBeenCalledWith(row.hash);
  });

  it('cancels stale loads and recovers from a failure, empty data and a cleared path', () => {
    const pending = new Subject<BlameLine[]>();
    getBlame.and.returnValues(
      pending,
      throwError(() => ({ error: { error: 'missing' } })),
      of([]),
      of([row]),
    );
    const fixture = TestBed.createComponent(BlameComponent);
    const view = fixture.componentInstance;
    view.file = 'old';
    expect(view.loading()).toBeTrue();
    view.file = 'new';
    expect(pending.observed).toBeFalse();
    expect(view.error()).toBe('missing');
    view.retry();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No blame data');
    view.retry();
    expect(view.rows().length).toBe(1);
    view.file = null;
    expect(view.rows()).toEqual([]);
    expect(view.loading()).toBeFalse();
    expect(view.error()).toBeNull();
  });
});
