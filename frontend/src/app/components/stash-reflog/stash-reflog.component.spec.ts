import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { GitService } from '../../services/git.service';
import { StashReflogComponent } from './stash-reflog.component';

describe('Stash and reflog', () => {
  const git = { getStashes: jasmine.createSpy('stashes'), getReflog: jasmine.createSpy('reflog') };
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [StashReflogComponent],
      providers: [{ provide: GitService, useValue: git }],
    });
  });

  it('switches away from a pending stash list and retries the current tab', () => {
    const pending = new Subject<never>();
    git.getStashes.and.returnValues(pending, of([]));
    git.getReflog.and.returnValues(
      throwError(() => new Error()),
      of([{ shortHash: 'abc1234', action: 'reset', message: 'back' }]),
    );
    const fixture = TestBed.createComponent(StashReflogComponent);
    fixture.detectChanges();
    const tabs = fixture.nativeElement.querySelectorAll('.tab');
    tabs[1].click();
    fixture.detectChanges();
    expect(pending.observed).toBeFalse();
    expect(fixture.componentInstance.error()).toContain('reflog');
    fixture.nativeElement.querySelector('.error button').click();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('abc1234');
    expect(tabs[1].getAttribute('aria-pressed')).toBe('true');
    tabs[0].click();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No stashes');
  });

  it('recovers the stash list after an error and displays an empty reflog', () => {
    git.getStashes.and.returnValues(
      throwError(() => new Error()),
      of([{ index: 0, message: 'work in progress' }]),
    );
    git.getReflog.and.returnValue(of([]));
    const fixture = TestBed.createComponent(StashReflogComponent);
    fixture.detectChanges();
    expect(fixture.componentInstance.error()).toContain('stashes');
    fixture.componentInstance.retry();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('work in progress');
    fixture.nativeElement.querySelectorAll('.tab')[1].click();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No reflog entries');
  });
});
