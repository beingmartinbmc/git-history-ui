import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { Subject, catchError, map, of, switchMap } from 'rxjs';
import { DiffFile, DiffFileMeta } from '../../models/git.models';
import { GitService } from '../../services/git.service';
import { UiStateService } from '../../services/ui-state.service';
import { DiffViewerComponent } from '../diff-viewer/diff-viewer.component';
import { downloadText } from '../../utils/dom';

@Component({
  selector: 'app-branch-compare',
  standalone: true,
  imports: [CommonModule, FormsModule, DiffViewerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="compare-page" [attr.aria-busy]="loading()">
      <div class="compare-header">
        <h2>Compare revisions</h2>
        <div class="selectors">
          <select [(ngModel)]="fromRef" class="ref-select" aria-label="Base ref">
            <option value="">Select base ref…</option>
            <option value="HEAD">HEAD</option>
            @if (
              fromRef &&
              fromRef !== 'HEAD' &&
              !branches().includes(fromRef) &&
              !tags().includes(fromRef)
            ) {
              <option [value]="fromRef">{{ fromRef }}</option>
            }
            <option *ngFor="let b of branches()" [value]="b">{{ b }}</option>
            <option *ngFor="let t of tags()" [value]="t">{{ t }}</option>
          </select>
          <button
            class="btn"
            (click)="swap()"
            aria-label="Swap base and head"
            title="Swap base and head"
          >
            ⇄
          </button>
          <select [(ngModel)]="toRef" class="ref-select" aria-label="Head ref">
            <option value="">Select head ref…</option>
            <option value="HEAD">HEAD</option>
            @if (
              toRef && toRef !== 'HEAD' && !branches().includes(toRef) && !tags().includes(toRef)
            ) {
              <option [value]="toRef">{{ toRef }}</option>
            }
            <option *ngFor="let b of branches()" [value]="b">{{ b }}</option>
            <option *ngFor="let t of tags()" [value]="t">{{ t }}</option>
          </select>
          <button
            class="btn btn-primary"
            (click)="compare()"
            [disabled]="!fromRef || !toRef || loading()"
          >
            {{ loading() ? 'Loading…' : 'Compare' }}
          </button>
          <ng-container *ngIf="range && files().length <= 50">
            <button class="btn" (click)="copyPortableLink()">Copy portable link</button>
            <button class="btn" (click)="copyMarkdownReport()">Copy Markdown report</button>
            <button class="btn" (click)="downloadReport()">Download report</button>
          </ng-container>
        </div>
      </div>

      <p class="file-status" role="status" *ngIf="notice()">{{ notice() }}</p>
      <p class="empty" *ngIf="!compared() && !loading()">
        Choose a base and head to review changes between branches or tags.
      </p>
      <div class="error" role="alert" *ngIf="error() as err">
        {{ err }} <button type="button" (click)="retry()">Retry</button>
      </div>

      <div class="results" *ngIf="files().length">
        <div class="summary">
          <strong>{{ range?.from }} → {{ range?.to }}</strong>
          {{ files().length }} {{ files().length === 1 ? 'file' : 'files' }} changed
          <span class="add">+{{ totalAdditions() }}</span>
          <span class="del">-{{ totalDeletions() }}</span>
        </div>
        <section class="panel-card browser" aria-label="Changed files">
          <div class="tools">
            <input
              type="search"
              class="input"
              placeholder="Filter paths…"
              aria-label="Filter changed files"
              [ngModel]="filter()"
              (ngModelChange)="filter.set($event)"
            />
            <select
              class="select"
              aria-label="Sort changed files"
              [ngModel]="sort()"
              (ngModelChange)="sort.set($event)"
            >
              <option value="path">Path</option>
              <option value="churn">Most changes</option>
            </select>
          </div>
          <div class="file-list">
            <p class="file-status" role="status" *ngIf="!visibleFiles().length">
              No files match this path.
            </p>
            <button
              *ngFor="let f of visibleFiles()"
              [attr.aria-pressed]="f.file === activePath()"
              [title]="f.oldFile ? f.oldFile + ' → ' + f.file : f.file"
              class="file"
              [class.selected]="f.file === activePath()"
              (click)="openFile(f)"
            >
              <span class="status-dot" [attr.data-status]="f.status" [attr.aria-label]="f.status">{{
                f.status[0] | uppercase
              }}</span>
              <span class="path">{{ f.file }}</span>
              <span class="counts">
                <span class="add" *ngIf="f.additions">+{{ f.additions }}</span>
                <span class="del" *ngIf="f.deletions">−{{ f.deletions }}</span>
              </span>
            </button>
          </div>
        </section>
        <section class="panel-card patch" aria-label="File changes">
          <div class="file-status" role="status" *ngIf="loadingFile()">Loading diff…</div>
          <div class="error" role="alert" *ngIf="fileError() as err">
            {{ err }} <button class="btn" (click)="retryFile()">Retry</button>
          </div>
          <app-diff-viewer *ngIf="activeFile()" [fileInput]="activeFile()" />
        </section>
      </div>

      <div class="empty" *ngIf="!files().length && compared() && !loading() && !error()">
        No differences between these refs.
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        padding: 1rem;
        overflow: auto;
        background: var(--bg-app);
      }
      .compare-page {
        display: flex;
        flex-direction: column;
        min-height: 100%;
      }
      .results {
        flex: 1;
        display: grid;
        grid-template-columns: clamp(300px, 29%, 480px) minmax(0, 1fr);
        grid-template-rows: auto minmax(360px, 1fr);
        gap: 0.75rem;
      }
      .summary {
        grid-column: 1 / -1;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.65rem;
        overflow-wrap: anywhere;
      }
      .browser {
        display: flex;
        flex-direction: column;
        min-height: 0;
      }
      .tools {
        display: flex;
        gap: 0.35rem;
        padding: 0.6rem;
      }
      .tools input {
        min-width: 0;
        flex: 1;
      }
      .tools select {
        max-width: 45%;
      }
      .patch {
        overflow: hidden;
      }
      .patch > div {
        padding: 1rem;
      }
      @media (max-width: 860px) {
        .results {
          grid-template-columns: minmax(0, 1fr);
          grid-template-rows: auto auto minmax(440px, 1fr);
        }
        .browser {
          max-height: 32vh;
        }
      }
      .compare-header h2 {
        margin: 0 0 0.75rem;
        font-size: 18px;
      }
      .selectors {
        display: flex;
        gap: 0.5rem;
        align-items: center;
        flex-wrap: wrap;
      }
      .ref-select {
        padding: 0.4rem 0.6rem;
        background: var(--bg-surface);
        border: 1px solid var(--border-soft);
        border-radius: var(--radius-sm);
        color: var(--fg-primary);
        font-size: 13px;
        width: clamp(120px, 28vw, 260px);
      }
      .arrow {
        font-size: 16px;
        color: var(--fg-muted);
      }
      .error {
        color: var(--danger);
        margin: 0.5rem 0;
        font-size: 13px;
      }
      .error button {
        margin-left: 0.4rem;
      }
      .summary {
        padding: 0.6rem 0;
        font-size: 13px;
        color: var(--fg-secondary);
        border-bottom: 1px solid var(--border-soft);
      }
      .add {
        color: var(--success);
      }
      .del {
        color: var(--danger);
      }
      .file-status {
        padding: 0.4rem 0;
        font-size: 12px;
        color: var(--fg-muted);
      }
      .file-list {
        display: flex;
        flex-direction: column;
        max-height: 65vh;
        overflow-y: auto;
        border-bottom: 1px solid var(--border-soft);
      }
      .file {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.65rem;
        background: transparent;
        border: 0;
        color: inherit;
        cursor: pointer;
        font-size: 12px;
        text-align: left;
      }
      .file:hover {
        background: var(--bg-hover);
      }
      .file.selected {
        background: color-mix(in oklab, var(--accent) 15%, transparent);
      }
      .file .path {
        flex: 1;
        font-family: var(--font-mono);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .status-dot {
        font: bold 12px var(--font-mono);
        color: var(--accent);
      }
      .status-dot[data-status='added'] {
        color: var(--success);
      }
      .status-dot[data-status='deleted'] {
        color: var(--danger);
      }
      .counts {
        display: flex;
        gap: 4px;
        font-family: var(--font-mono);
        font-size: 11px;
      }
      .empty {
        padding: 2rem;
        text-align: center;
        color: var(--fg-muted);
      }
    `,
  ],
})
export class BranchCompareComponent {
  private git = inject(GitService);
  private state = inject(UiStateService);
  private route = inject(ActivatedRoute, { optional: true });
  private router = inject(Router, { optional: true });
  private destroyRef = inject(DestroyRef);

  branches = this.state.branches;
  tags = this.state.tags;

  fromRef = '';
  toRef = '';
  files = signal<DiffFileMeta[]>([]);
  activePath = signal<string | null>(null);
  /** Full patch of `activePath`, fetched on selection. */
  activeFile = signal<DiffFile | null>(null);
  loadingFile = signal(false);
  fileError = signal<string | null>(null);
  loading = signal(false);
  error = signal<string | null>(null);
  compared = signal(false);

  readonly filter = signal('');
  readonly sort = signal<'path' | 'churn'>('path');
  readonly notice = signal('');
  readonly visibleFiles = computed(() => {
    const term = this.filter().trim().toLowerCase();
    const files = this.files().filter(
      (f) => f.file.toLowerCase().includes(term) || f.oldFile?.toLowerCase().includes(term),
    );
    return this.sort() === 'churn'
      ? files.sort((a, b) => b.additions + b.deletions - a.additions - a.deletions)
      : files;
  });
  totalAdditions = signal(0);
  totalDeletions = signal(0);
  private readonly requests = new Subject<{ from: string; to: string }>();
  private pendingActiveFile = '';
  private reportSub?: { unsubscribe(): void };
  private fileSub?: { unsubscribe(): void };
  private requested?: { from: string; to: string };
  range: { from: string; to: string } | null = null;

  constructor() {
    // A direct /compare visit never loads the History stream that normally fills these.
    this.git
      .getBranches()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (b) => this.branches.set(b),
        error: () => this.notice.set('Unable to load branches.'),
      });
    this.git
      .getTags()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (t) => this.tags.set(t),
        error: () => this.notice.set('Unable to load tags.'),
      });
    this.requests
      .pipe(
        switchMap(({ from, to }) => {
          this.loading.set(true);
          this.error.set(null);
          this.requested = { from, to };
          this.range = null;
          this.reportSub?.unsubscribe();
          this.notice.set('');
          this.filter.set('');
          this.files.set([]);
          this.selectFile(null);
          this.totalAdditions.set(0);
          this.totalDeletions.set(0);
          this.compared.set(false);
          return this.git.getRangeDiffFiles(from, to).pipe(
            map(({ files }) => ({ files, from, to, error: null })),
            catchError((error) =>
              of({ files: null, from, to, error: error?.error?.error ?? 'Failed to compare' }),
            ),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe(({ files, from, to, error }) => {
        this.loading.set(false);
        this.compared.set(true);
        if (error) {
          this.error.set(error);
          return;
        }
        const next = files ?? [];
        this.range = { from, to };
        this.files.set(next);
        this.selectFile(
          next.find((file) => file.file === this.pendingActiveFile) ?? next[0] ?? null,
        );
        this.totalAdditions.set(next.reduce((sum, file) => sum + file.additions, 0));
        this.totalDeletions.set(next.reduce((sum, file) => sum + file.deletions, 0));
      });
    this.route?.queryParamMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const from = params.get('from')?.trim() ?? '';
      const to = params.get('to')?.trim() ?? '';
      if (!from || !to) return;
      this.pendingActiveFile = params.get('activeFile') ?? '';
      this.fromRef = from;
      this.toRef = to;
      if (from !== this.requested?.from || to !== this.requested.to) {
        this.requests.next({ from, to });
      } else if (
        this.range &&
        this.pendingActiveFile &&
        this.pendingActiveFile !== this.activePath()
      ) {
        const target = this.files().find((f) => f.file === this.pendingActiveFile);
        if (target) this.selectFile(target);
      }
    });
    this.destroyRef.onDestroy(() => {
      this.reportSub?.unsubscribe();
      this.fileSub?.unsubscribe();
    });
  }

  /** Lazy flow: the list carries no patches, so fetch just the picked file. */
  selectFile(meta: DiffFileMeta | null) {
    this.fileSub?.unsubscribe();
    this.activePath.set(meta?.file ?? null);
    this.activeFile.set(null);
    this.fileError.set(null);
    if (!meta || !this.range) {
      this.loadingFile.set(false);
      return;
    }
    this.loadingFile.set(true);
    this.fileSub = this.git.getRangeDiffFile(this.range.from, this.range.to, meta.file).subscribe({
      next: (file) => {
        this.activeFile.set(file);
        this.loadingFile.set(false);
      },
      error: (err) => {
        this.fileError.set(err?.error?.error ?? `Failed to load ${meta.file}`);
        this.loadingFile.set(false);
      },
    });
  }

  openFile(meta: DiffFileMeta) {
    if (!this.range || meta.file === this.activePath()) return;
    this.selectFile(meta);
    void this.router?.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams: { activeFile: meta.file },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  retryFile() {
    this.selectFile(this.files().find((f) => f.file === this.activePath()) ?? null);
  }

  swap() {
    [this.fromRef, this.toRef] = [this.toRef, this.fromRef];
    this.compare();
  }

  compare() {
    if (!this.fromRef || !this.toRef) return;
    this.pendingActiveFile = '';
    void this.router?.navigate([], {
      relativeTo: this.route ?? undefined,
      queryParams: { from: this.fromRef, to: this.toRef, activeFile: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    this.requests.next({ from: this.fromRef, to: this.toRef });
  }

  retry() {
    this.compare();
  }

  copyPortableLink() {
    if (!this.range) return;
    this.reportSub?.unsubscribe();
    this.reportSub = this.git
      .createPortableLink({
        view: 'compare',
        ...this.range,
        activeFile: this.activePath() ?? undefined,
      })
      .subscribe({
        next: ({ url }) => void this.copy(url),
        error: () => this.notice.set('Unable to create a portable link.'),
      });
  }

  private async copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.notice.set('Copied to clipboard.');
    } catch {
      this.notice.set('Clipboard unavailable. Download the report instead.');
    }
  }

  copyMarkdownReport() {
    this.report(false);
  }

  downloadReport() {
    this.report(true);
  }

  private report(download: boolean) {
    if (!this.range) return;
    const { from, to } = this.range;
    this.reportSub?.unsubscribe();
    this.reportSub = this.git.getRangeReportMarkdown(from, to).subscribe({
      next: (markdown) =>
        download
          ? downloadText(`git-investigation-${safeName(from)}-${safeName(to)}.md`, markdown)
          : void this.copy(markdown),
      error: () => this.notice.set('Unable to load the report.'),
    });
  }
}

function safeName(value: string): string {
  return value.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 60);
}
