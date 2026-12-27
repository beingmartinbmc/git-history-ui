import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { DiffFile } from '../../models/git.models';
import { InsightsService } from '../../services/insights.service';
import { DiffViewerComponent } from './diff-viewer.component';

describe('DiffViewerComponent', () => {
  const summaries = new Subject<{ summary: string; provider: string }>();

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [DiffViewerComponent],
      providers: [{ provide: InsightsService, useValue: { summarizeDiff: () => summaries } }],
    });
  });

  function create(file: DiffFile | null) {
    const fixture = TestBed.createComponent(DiffViewerComponent);
    fixture.componentInstance.fileInput = file;
    fixture.detectChanges();
    return fixture;
  }

  it('keeps header-like edits and drops the trailing newline without losing blank context', () => {
    const viewer = create(
      diffFile('@@ -1,2 +1,2 @@\n--- before\n+++ after\n \n'),
    ).componentInstance;
    expect(viewer.parsed().map((row) => row.type)).toEqual(['hunk', 'del', 'add', 'context']);
    expect(viewer.parsed()[3].oldNo).toBe(2);
    viewer.fileInput = diffFile('--- a/other\n+++ b/other\n');
    expect(viewer.parsed().map((row) => row.type)).toEqual(['meta', 'meta']);
  });

  it('drops the in-flight summarize request when the file changes or the view is destroyed', () => {
    const fixture = create(diffFile('@@ -1 +1 @@\n-a\n+b'));
    fixture.componentInstance.onSummarize();
    expect(summaries.observers.length).toBe(1);

    fixture.componentInstance.fileInput = diffFile('@@ -1 +1 @@\n-c\n+d');
    expect(summaries.observers.length).toBe(0);
    expect(fixture.componentInstance.summarizing()).toBeFalse();

    fixture.componentInstance.onSummarize();
    fixture.destroy();
    expect(summaries.observers.length).toBe(0);
  });

  it('streams large diffs in geometrically growing batches', () => {
    const queue: IdleRequestCallback[] = [];
    spyOn(window, 'requestIdleCallback').and.callFake((cb: IdleRequestCallback) => {
      queue.push(cb);
      return queue.length;
    });
    const body = Array.from({ length: 11999 }, (_, i) => `+line ${i}`).join('\n');
    const fixture = create(diffFile(`@@ -0,0 +1,11999 @@\n${body}`));
    const sizes: number[] = [];
    while (queue.length) {
      queue.shift()!({} as IdleDeadline);
      sizes.push(fixture.componentInstance.parsed().length);
    }
    expect(sizes).toEqual([2000, 6000, 12000]);
    fixture.destroy();
  });

  it('keeps the CSS line-height equal to the virtual-scroll item size', () => {
    const fixture = create(diffFile('@@ -1 +1 @@\n-a\n+b'));
    const viewport = fixture.nativeElement.querySelector('.virtual-pre') as HTMLElement;
    expect(getComputedStyle(viewport).lineHeight).toBe('19px');
  });

  it('shows both split panes in one row and aligns context after unmatched edits', async () => {
    const fixture = create(diffFile('@@ -1,3 +1,2 @@\n-old\n-gone\n+new\n shared'));
    fixture.nativeElement.style.height = '400px';
    fixture.componentInstance.mode.set('split');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const split: HTMLElement = fixture.nativeElement.querySelector('.split');
    const [left, right] = Array.from(split.querySelectorAll<HTMLElement>('.side'));
    const before = left.getBoundingClientRect();
    const after = right.getBoundingClientRect();
    expect(before.width).toBeGreaterThan(0);
    expect(after.width).toBeCloseTo(before.width, 0);
    expect(before.top).toBe(after.top);
    expect(before.right).toBeLessThanOrEqual(after.left);
    expect(after.right).toBeLessThanOrEqual(split.getBoundingClientRect().right);
    expect(right.querySelector('.empty')?.getBoundingClientRect().height).toBe(19);
    expect(left.querySelector('.line:last-child')?.getBoundingClientRect().top).toBe(
      right.querySelector('.line:last-child')?.getBoundingClientRect().top,
    );
  });

  it('aligns uneven edits with empty cells and highlights only the changed words safely', () => {
    const viewer = create(
      diffFile('@@ -1,3 +1,2 @@\n-<b>old</b>\n-gone\n+<b>new</b>\n shared'),
    ).componentInstance;
    const { left, right } = viewer.splitLines();
    expect(left.map((row) => row.type)).toEqual(['hunk', 'del', 'del', 'context']);
    expect(right.map((row) => row.type)).toEqual(['hunk', 'add', 'empty', 'context']);
    expect(left[3].no).toBe(3);
    expect(right[3].no).toBe(2);
    expect(viewer.renderSide(left[1])).toContain('<span class="word-changed">old</span>');
    expect(viewer.renderSide(right[1])).toContain('&lt;b&gt;<span class="word-changed">new</span>');
    expect(viewer.renderSide(right[2])).toBe('');
  });

  it('falls back to escaped text for expensive word comparisons and unknown file types', () => {
    const viewer = create(null).componentInstance;
    const line = '<tag> & '.repeat(200);
    viewer.fileInput = {
      ...diffFile(`@@ -1 +1,2 @@\n-${line}\n+${line}x\n+extra`),
      file: 'notes.unknown',
    };
    const { left, right } = viewer.splitLines();
    expect(left[2].type).toBe('empty');
    expect(right[1].html).toBeUndefined();
    expect(viewer.renderSide(right[1])).toEqual('&lt;tag&gt; &amp; '.repeat(200) + 'x');
  });

  it('collapses internal and trailing context, then restores the original line numbers', () => {
    const viewer = create(
      diffFile('@@ -1,14 +1,15 @@\n' + ' same\n'.repeat(9) + '+added\n' + ' end\n'.repeat(5)),
    ).componentInstance;
    const visible = viewer.visibleUnifiedLines().map((row) => row.text);
    expect(visible).toContain('... 3 unchanged lines hidden ...');
    expect(visible.at(-1)).toBe('... 2 unchanged lines hidden ...');
    viewer.toggleCollapsed();
    expect(viewer.visibleUnifiedLines().at(-1)).toEqual({
      type: 'context',
      text: 'end',
      oldNo: 14,
      newNo: 15,
    });
  });

  it('ignores queued work after switching files and clearing the viewer', () => {
    const queue: IdleRequestCallback[] = [];
    spyOn(window, 'requestIdleCallback').and.callFake((cb) => queue.push(cb));
    const viewer = create(
      diffFile('@@ -0,0 +1,5001 @@\n' + '+old\n'.repeat(5001)),
    ).componentInstance;
    expect(queue.length).toBe(1);
    viewer.fileInput = diffFile('@@ -0,0 +1 @@\n+new');
    queue[0]({} as IdleDeadline);
    expect(viewer.parsed().map((row) => row.text)).toEqual(['@@ -0,0 +1 @@', 'new']);
    viewer.fileInput = null;
    expect(viewer.parsed()).toEqual([]);
  });

  function diffFile(changes: string): DiffFile {
    return { file: 'a.ts', status: 'modified', additions: 1, deletions: 1, changes };
  }
});
