import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, ParamMap, Router, RouterLink } from '@angular/router';
import { EMPTY, Subject, catchError, merge, switchMap } from 'rxjs';
import { Commit } from '../../models/git.models';
import { GitService } from '../../services/git.service';

@Component({
  selector: 'app-code-search',
  standalone: true,
  imports: [DatePipe, FormsModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main>
      <h1>Code search</h1>
      <p>Find the commit that introduced, changed or removed a line of code.</p>
      <form class="panel-card" (ngSubmit)="search()">
        <div class="fields">
          <label class="pattern"
            >Text or pattern
            <input
              name="pattern"
              class="input"
              type="search"
              required
              maxlength="500"
              placeholder="e.g. calculateTotal"
              spellcheck="false"
              [(ngModel)]="pattern"
            />
          </label>
          <label
            >Match
            <select class="select" name="mode" [(ngModel)]="mode">
              <option value="S">Literal text (−S)</option>
              <option value="G">Regular expression (−G)</option>
            </select>
          </label>
          <button class="btn btn-primary" [disabled]="!pattern" type="submit">Search code</button>
        </div>
        <p>
          {{
            mode === 'S'
              ? 'Find changes in the number of occurrences of this exact text.'
              : 'Match added or removed lines with a Git extended regular expression.'
          }}
        </p>
        <div class="fields scope">
          <label
            >Branch or tag<input
              class="input"
              name="branch"
              placeholder="HEAD"
              [(ngModel)]="branch"
          /></label>
          <label
            >File or folder<input
              class="input"
              name="file"
              placeholder="All paths"
              [(ngModel)]="file"
          /></label>
          <label
            >Author<input
              class="input"
              name="author"
              placeholder="All authors"
              [(ngModel)]="author"
          /></label>
          <label>From<input class="input" type="date" name="since" [(ngModel)]="since" /></label>
          <label>Through<input class="input" type="date" name="until" [(ngModel)]="until" /></label>
        </div>
      </form>
      <div role="status">
        @if (loading()) {
          Searching history…
        } @else if (error()) {
          <span class="error">{{ error() }}</span>
        } @else if (result(); as page) {
          @if (page.commits.length) {
            {{ page.commits.length }} {{ page.commits.length === 1 ? 'match' : 'matches' }} on page
            {{ page.page }} for <code>{{ term() }}</code>
          } @else {
            No matching commits. Try a different pattern or broaden the filters.
          }
        }
      </div>
      @if (result(); as page) {
        @for (commit of page.commits; track commit.hash) {
          <a class="result" routerLink="/" [queryParams]="{ commit: commit.hash }">
            <code>{{ commit.shortHash }}</code>
            <span>{{ commit.subject }}</span>
            <small>{{ commit.author }} · {{ commit.date | date: 'mediumDate' }}</small>
          </a>
        }
        <nav aria-label="Code search pages">
          @if (page.page > 1) {
            <a
              class="btn"
              routerLink="."
              queryParamsHandling="merge"
              [queryParams]="{ page: page.page - 1 }"
              >← Previous</a
            >
          }
          @if (page.hasNext) {
            <a
              class="btn"
              routerLink="."
              queryParamsHandling="merge"
              [queryParams]="{ page: page.page + 1 }"
              >Next →</a
            >
          }
        </nav>
      }
    </main>
  `,
  styles: `
    :host {
      overflow: auto;
      min-height: 0;
    }
    main {
      max-width: 1050px;
      margin: auto;
      padding: clamp(1rem, 4vw, 3rem);
    }
    h1 {
      font-size: 24px;
      font-weight: 650;
      letter-spacing: -0.03em;
    }
    p,
    small,
    [role='status'] {
      color: var(--fg-secondary);
    }
    form {
      margin-top: 1.5rem;
      padding: 1.25rem;
    }
    .fields,
    nav {
      display: flex;
      flex-wrap: wrap;
      gap: 0.8rem;
      align-items: end;
    }
    label {
      display: grid;
      gap: 0.35rem;
      font-size: 12px;
      font-weight: 600;
    }
    input,
    select {
      font-weight: 400;
      min-width: 0;
      width: 100%;
      height: 36px;
    }
    .pattern {
      flex: 1 1 260px;
      min-width: 0;
    }
    .pattern input,
    code {
      font-family: var(--font-mono);
    }
    form p {
      margin: 0.6rem 0 1rem;
      font-size: 13px;
    }
    .scope label {
      flex: 1 1 135px;
      min-width: 0;
    }
    [role='status'],
    nav {
      padding: 1.25rem 0;
      font-size: 13px;
      overflow-wrap: anywhere;
    }
    .error {
      color: var(--danger);
    }
    .result {
      display: grid;
      grid-template-columns: auto 1fr auto;
      gap: 1rem;
      align-items: baseline;
      padding: 0.9rem;
      border-top: 1px solid var(--border-soft);
      overflow-wrap: anywhere;
    }
    code {
      color: var(--accent);
    }
    .result:hover {
      background: var(--bg-hover);
    }
    @media (max-width: 650px) {
      .result {
        grid-template-columns: auto 1fr;
        gap: 0.3rem 0.6rem;
      }
      small {
        grid-column: 2;
      }
    }
  `,
})
export class CodeSearchComponent {
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private retry = new Subject<ParamMap>();
  private git = inject(GitService);
  pattern = '';
  mode = 'S';
  branch = '';
  file = '';
  author = '';
  since = '';
  until = '';
  readonly loading = signal(false);
  readonly error = signal('');
  readonly term = signal('');
  readonly result = signal<{ commits: Commit[]; page: number; hasNext: boolean } | null>(null);

  constructor() {
    merge(this.route.queryParamMap, this.retry)
      .pipe(
        switchMap((params) => {
          this.pattern = params.get('pattern') ?? '';
          this.mode = params.get('mode') === 'G' ? 'G' : 'S';
          this.branch = params.get('branch') ?? '';
          this.file = params.get('file') ?? '';
          this.author = params.get('author') ?? '';
          this.since = params.get('since') ?? '';
          this.until = params.get('until') ?? '';
          this.term.set(this.pattern);
          this.result.set(null);
          this.error.set('');
          this.loading.set(!!this.pattern);
          if (!this.pattern) return EMPTY;
          return this.git
            .searchCode({ ...this.params(), page: params.get('page') ?? '1', pageSize: '25' })
            .pipe(
              catchError((err) => {
                this.loading.set(false);
                this.error.set(
                  err?.error?.error ?? 'Search failed. Check your pattern and try again.',
                );
                return EMPTY;
              }),
            );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((result) => {
        this.result.set(result);
        this.loading.set(false);
      });
  }

  private params() {
    const { pattern, mode, branch, file, author, since, until } = this;
    return Object.fromEntries(
      Object.entries({ pattern, mode, branch, file, author, since, until }).filter(
        ([, value]) => value,
      ),
    );
  }

  search() {
    if (!this.pattern) return;
    const target = this.router.createUrlTree(['/code'], { queryParams: this.params() });
    if (this.router.serializeUrl(target) === this.router.url)
      this.retry.next(this.route.snapshot.queryParamMap);
    else void this.router.navigateByUrl(target);
  }
}
