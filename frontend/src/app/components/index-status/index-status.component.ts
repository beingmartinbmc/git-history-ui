import { CommonModule, DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnDestroy,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IndexStatus } from '../../models/git.models';
import { GitService } from '../../services/git.service';

@Component({
  selector: 'app-index-status',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="index-card" *ngIf="status() as s" aria-live="polite">
      <div class="main">
        <span class="dot" [class.running]="s.running" [class.off]="!s.available"></span>
        <div>
          <strong>{{ title() }}</strong>
          <span>{{ subtitle() }}</span>
        </div>
      </div>
      <div class="actions" *ngIf="s.available">
        <button
          class="btn btn-ghost"
          type="button"
          *ngIf="!s.running"
          (click)="build()"
          [disabled]="busy() || s.running"
        >
          Build
        </button>
        <button
          class="btn btn-ghost"
          type="button"
          *ngIf="!s.running && s.total"
          (click)="rebuild()"
          [disabled]="busy() || s.running"
        >
          Rebuild
        </button>
        <button
          class="btn btn-ghost"
          type="button"
          *ngIf="s.running"
          (click)="cancel()"
          [disabled]="busy() || !s.running"
        >
          Cancel
        </button>
      </div>
    </section>
  `,
  styles: [
    `
      .index-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 0.2rem 1rem;
        border-top: 1px solid var(--border-soft);
        background: var(--bg-elevated);
        color: var(--fg-secondary);
        font-size: 12px;
      }
      .main {
        display: flex;
        align-items: center;
        gap: 0.55rem;
        min-width: 0;
      }
      .main div {
        display: flex;
        align-items: baseline;
        gap: 0.75rem;
        min-width: 0;
      }
      strong {
        white-space: nowrap;
        color: var(--fg-primary);
        font-weight: 600;
      }
      span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dot {
        width: 9px;
        height: 9px;
        border-radius: 999px;
        background: var(--accent);
        box-shadow: 0 0 0 3px var(--accent-ring);
        flex: 0 0 auto;
      }
      .dot.running {
        animation: pulse 1s ease-in-out infinite;
      }
      .dot.off {
        background: var(--fg-subtle);
        box-shadow: none;
      }
      .actions {
        display: flex;
        gap: 0.3rem;
      }
      .actions .btn {
        font-size: 11px;
        padding: 0.25rem 0.45rem;
      }
      @keyframes pulse {
        0%,
        100% {
          opacity: 0.55;
          transform: scale(0.9);
        }
        50% {
          opacity: 1;
          transform: scale(1.1);
        }
      }
      @media (max-width: 760px) {
        .index-card {
          padding: 0.25rem 0.5rem;
        }
        .main div {
          flex-direction: column;
          gap: 0;
        }
        .main div span {
          max-width: 100%;
        }
        strong {
          white-space: normal;
        }
      }
    `,
  ],
})
export class IndexStatusComponent implements OnDestroy {
  private destroyRef = inject(DestroyRef);
  private git = inject(GitService);
  private doc = inject(DOCUMENT);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onVisibilityChange = () => {
    if (this.doc.visibilityState === 'hidden') this.clearTimer();
    else this.refresh();
  };

  status = signal<IndexStatus | null>(null);
  busy = signal(false);
  title = computed(() => {
    const s = this.status();
    if (!s) return 'Index status';
    if (!s.available) return 'SQLite index unavailable';
    if (s.running) return `Index ${s.progress.phase}`;
    if (s.progress.phase === 'error') return 'Index build failed';
    if (s.total > 0) return 'Search index ready';
    return 'Search index not built';
  });
  subtitle = computed(() => {
    const s = this.status();
    if (!s) return 'Checking…';
    if (!s.available) return 'Install optional better-sqlite3 support to enable indexed search.';
    const message = s.progress.message ? `${s.progress.message}. ` : '';
    const indexed = s.running ? s.progress.indexed : s.total;
    const count = indexed ? `${indexed.toLocaleString()} commits` : 'No commits indexed';
    const built = s.builtAt ? `Built ${new Date(s.builtAt).toLocaleString()}` : 'Never built';
    return `${message}${count}. ${built}.`;
  });

  constructor() {
    this.doc.addEventListener?.('visibilitychange', this.onVisibilityChange);
    if (this.doc.visibilityState !== 'hidden') this.refresh();
  }

  ngOnDestroy(): void {
    this.clearTimer();
    this.doc.removeEventListener?.('visibilitychange', this.onVisibilityChange);
  }

  build(): void {
    this.run(() => this.git.buildIndex());
  }

  rebuild(): void {
    this.run(() => this.git.rebuildIndex());
  }

  cancel(): void {
    this.run(() => this.git.cancelIndexBuild());
  }

  private refresh(): void {
    if (this.doc.visibilityState === 'hidden') return;
    this.git
      .getIndexStatus()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.status.set(s);
          if (s.running) this.schedule(1000);
        },
        error: () => this.clearTimer(),
      });
  }

  private run(action: () => import('rxjs').Observable<IndexStatus>): void {
    this.busy.set(true);
    action()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => this.status.set(s),
        error: () => {
          this.busy.set(false);
          this.refresh();
        },
        complete: () => {
          if (this.destroyRef.destroyed) return;
          this.busy.set(false);
          this.refresh();
        },
      });
  }

  private schedule(ms: number): void {
    this.clearTimer();
    if (this.doc.visibilityState === 'hidden') return;
    this.timer = setTimeout(() => this.refresh(), ms);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
