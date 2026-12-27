import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { CheckoutsResponse } from '../../models/git.models';
import { GitService } from '../../services/git.service';
import { ThemeService } from '../../services/theme.service';
import { UiStateService } from '../../services/ui-state.service';
import { downloadBlob, isTyping } from '../../utils/dom';

@Component({
  selector: 'app-toolbar',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, RouterLinkActive],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <header class="toolbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">⎇</span>
        <div class="brand-text">
          <span class="brand-title">Git History</span>
          <span class="brand-sub" *ngIf="history() && totalLabel() as t">{{ t }}</span>
        </div>
      </div>

      <nav class="nav" aria-label="Repository views">
        <a
          routerLink="/"
          routerLinkActive="active"
          ariaCurrentWhenActive="page"
          [routerLinkActiveOptions]="{
            paths: 'exact',
            queryParams: 'ignored',
            matrixParams: 'ignored',
            fragment: 'ignored',
          }"
          >History</a
        >
        <a routerLink="/code" routerLinkActive="active" ariaCurrentWhenActive="page">Code search</a>
        <a routerLink="/timeline" routerLinkActive="active" ariaCurrentWhenActive="page"
          >Timeline</a
        >
        <a routerLink="/insights" routerLinkActive="active" ariaCurrentWhenActive="page"
          >Insights</a
        >
        <a routerLink="/wrapped" routerLinkActive="active" ariaCurrentWhenActive="page">Wrapped</a>
        <a routerLink="/compare" routerLinkActive="active" ariaCurrentWhenActive="page">Compare</a>
        <a routerLink="/stash" routerLinkActive="active" ariaCurrentWhenActive="page">Stash</a>
      </nav>

      <div
        *ngIf="history()"
        class="filters"
        id="toolbar-filters"
        [class.sheet-open]="filtersOpen()"
      >
        <label class="search" [class.search-nl]="state.searchMode() === 'nl'">
          <button
            type="button"
            class="search-mode"
            (click)="toggleSearchMode()"
            [title]="searchModeTooltip()"
            [attr.aria-label]="searchModeTooltip()"
          >
            <ng-container *ngIf="state.searchMode() === 'classic'">
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M9 2a7 7 0 1 1-4.32 12.5l-3.1 3.09a1 1 0 0 1-1.42-1.42l3.1-3.09A7 7 0 0 1 9 2Zm0 2a5 5 0 1 0 0 10A5 5 0 0 0 9 4Z"
                />
              </svg>
            </ng-container>
            <ng-container *ngIf="state.searchMode() === 'nl'">
              <span class="ai-pill">AI</span>
            </ng-container>
          </button>
          <input
            #searchInput
            class="search-input"
            type="text"
            [placeholder]="searchPlaceholder()"
            [ngModel]="searchValue()"
            (ngModelChange)="onSearchInput($event)"
            aria-label="Search commits"
          />
          <kbd class="kbd" *ngIf="!searchValue()">/</kbd>
        </label>

        <select
          class="select"
          [ngModel]="state.filters().branch ?? ''"
          (ngModelChange)="onBranch($event)"
          aria-label="Filter by branch"
        >
          <option value="">Current branch</option>
          <option *ngFor="let b of branchOptions()" [value]="b">{{ shortBranch(b) }}</option>
        </select>

        <select
          class="select author"
          [ngModel]="state.filters().author ?? ''"
          (ngModelChange)="onAuthor($event)"
          aria-label="Filter by author"
        >
          <option value="">All authors</option>
          <option *ngFor="let a of state.authors()" [value]="a">{{ a }}</option>
        </select>

        <input
          class="input date"
          type="date"
          [ngModel]="state.filters().since ?? ''"
          (ngModelChange)="onSince($event)"
          aria-label="Since date"
        />
        <input
          class="input date"
          type="date"
          [ngModel]="state.filters().until ?? ''"
          (ngModelChange)="onUntil($event)"
          aria-label="Until date"
        />

        <input
          class="input file"
          type="text"
          placeholder="path/to/file"
          [ngModel]="state.filters().file ?? ''"
          (ngModelChange)="onFile($event)"
          aria-label="Filter by file path"
        />
      </div>

      <div class="actions">
        <select
          #repoSelect
          class="select repo-switch"
          *ngIf="repos().checkouts.length > 1"
          (change)="onRepo(repoSelect)"
          aria-label="Switch repository"
        >
          <option
            *ngFor="let c of repos().checkouts"
            [value]="c.id"
            [selected]="c.id === repos().current"
          >
            {{ c.name }}
          </option>
        </select>
        <button
          type="button"
          *ngIf="history()"
          class="btn btn-ghost filters-toggle"
          (click)="filtersOpen.set(!filtersOpen())"
          [attr.aria-expanded]="filtersOpen()"
          aria-controls="toolbar-filters"
        >
          Filters
        </button>
        <button
          class="btn btn-ghost clear-filters"
          *ngIf="history() && activeFilterCount()"
          (click)="clearFilters()"
          title="Clear active filters"
        >
          Clear {{ activeFilterCount() }}
        </button>
        <button
          *ngIf="history()"
          type="button"
          class="btn btn-ghost view-toggle graph-toggle"
          [attr.aria-pressed]="state.graphVisible()"
          title="Toggle the commit graph"
          (click)="state.graphVisible.set(!state.graphVisible())"
        >
          Graph
        </button>
        <button
          *ngIf="history()"
          class="btn btn-ghost view-toggle"
          (click)="toggleViewMode()"
          [title]="viewModeTooltip()"
          [attr.aria-label]="viewModeTooltip()"
        >
          {{ state.viewMode() === 'grouped' ? 'Grouped' : 'Flat' }}
        </button>
        <button
          *ngIf="history()"
          class="btn btn-ghost view-toggle"
          (click)="exportCommits()"
          [disabled]="exporting()"
          title="Export commits matching the current filters as CSV"
        >
          Export
        </button>
        <button
          class="btn btn-ghost btn-icon"
          (click)="state.paletteOpen.set(true)"
          title="Command palette (⌘K)"
          aria-label="Open command palette"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M3 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3Zm3-1a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1Zm2 4h2v2H8Zm4 0h6v2h-6Zm-4 4h6v2H8Zm8 0h2v2h-2Z"
            />
          </svg>
        </button>
        <button
          class="btn btn-ghost btn-icon"
          (click)="state.shortcutsOpen.set(true)"
          title="Keyboard shortcuts (?)"
          aria-label="Open keyboard shortcuts"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M11 18h2v-2h-2Zm1-16a8 8 0 0 0-8 8h2a6 6 0 1 1 9.6 4.8c-1.06.8-1.6 1.42-1.6 3.2v.5h-2v-.5c0-2.6.94-3.5 2.13-4.39A4 4 0 1 0 8 10H6a6 6 0 0 1 6-8Z"
            />
          </svg>
        </button>
        <button
          class="btn btn-ghost btn-icon"
          (click)="theme.cycle()"
          [title]="themeLabel()"
          [attr.aria-label]="themeLabel()"
        >
          <svg
            *ngIf="theme.resolved() === 'light'"
            viewBox="0 0 24 24"
            width="16"
            height="16"
            aria-hidden="true"
          >
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              d="M12 4V2m0 20v-2m8-8h2M2 12h2m13.66-6.34 1.42-1.42M4.92 19.08l1.42-1.42m0-11.32L4.92 4.92m14.16 14.16-1.42-1.42M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10Z"
            />
          </svg>
          <svg
            *ngIf="theme.resolved() === 'dark'"
            viewBox="0 0 24 24"
            width="16"
            height="16"
            aria-hidden="true"
          >
            <path fill="currentColor" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
          </svg>
        </button>
        <a
          class="btn btn-ghost star-link"
          href="https://github.com/beingmartinbmc/git-history-ui"
          target="_blank"
          rel="noopener noreferrer"
          title="Star git-history-ui on GitHub"
          aria-label="Star git-history-ui on GitHub"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-1.94c-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.24 2.76.12 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.39-5.26 5.68.42.36.79 1.06.79 2.14v3.17c0 .31.21.68.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z"
            />
          </svg>
          Star
        </a>
      </div>
    </header>

    <div
      class="nl-chips"
      *ngIf="history() && state.searchMode() === 'nl' && state.nlInterpretation() as q"
    >
      <span class="chip-label">Interpreted as</span>
      <span class="chip" *ngIf="q.author">author: {{ q.author }}</span>
      <span class="chip" *ngIf="q.since">since: {{ q.since }}</span>
      <span class="chip" *ngIf="q.until">until: {{ q.until }}</span>
      <span class="chip" *ngFor="let k of q.keywords">{{ k }}</span>
      <span class="chip muted" *ngIf="q.keywords.length === 0 && !q.author && !q.since"
        >no structured filters detected</span
      >
    </div>

    <div class="filter-chips" *ngIf="history() && activeFilterCount()">
      <span class="chip-label">Active filters</span>
      <button
        class="chip active"
        *ngIf="state.filters().branch as b"
        (click)="onBranch('')"
        aria-label="Remove branch filter"
      >
        branch: {{ shortBranch(b) }} <span aria-hidden="true">×</span>
      </button>
      <button
        class="chip active"
        *ngIf="state.filters().author as a"
        (click)="onAuthor('')"
        aria-label="Remove author filter"
      >
        author: {{ a }} <span aria-hidden="true">×</span>
      </button>
      <button
        class="chip active"
        *ngIf="state.filters().since as s"
        (click)="onSince('')"
        aria-label="Remove start date filter"
      >
        since: {{ s }} <span aria-hidden="true">×</span>
      </button>
      <button
        class="chip active"
        *ngIf="state.filters().until as u"
        (click)="onUntil('')"
        aria-label="Remove end date filter"
      >
        until: {{ u }} <span aria-hidden="true">×</span>
      </button>
      <button
        class="chip active"
        *ngIf="state.filters().file as f"
        (click)="onFile('')"
        aria-label="Remove file filter"
      >
        file: {{ f }} <span aria-hidden="true">×</span>
      </button>
      <button
        class="chip active"
        *ngIf="state.filters().search as q"
        (click)="onSearchInput('')"
        aria-label="Remove search filter"
      >
        search: {{ q }} <span aria-hidden="true">×</span>
      </button>
    </div>

    <div class="export-notice" role="status" aria-live="polite" [hidden]="!exportNotice()">
      {{ exportNotice() }}
      <button type="button" class="chip" (click)="exportNotice.set(null)">Dismiss</button>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
        position: sticky;
        top: 0;
        z-index: 50;
        background: color-mix(in oklab, var(--bg-glass) 94%, transparent);
        backdrop-filter: blur(16px) saturate(1.2);
        border-bottom: 1px solid var(--border-soft);
        box-shadow: var(--shadow-sm);
      }
      .toolbar {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center;
        column-gap: 0.75rem;
        row-gap: 0.4rem;
        padding: 0.65rem 1rem 0.55rem;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 0.6rem;
        padding-right: 0.25rem;
      }
      .brand-mark {
        width: 32px;
        height: 32px;
        border-radius: 8px;
        display: grid;
        place-items: center;
        background: linear-gradient(135deg, var(--accent), #06b6d4);
        color: var(--accent-fg);
        box-shadow: var(--shadow-glow);
        font-weight: 700;
        font-size: 18px;
      }
      .brand-text {
        display: flex;
        flex-direction: column;
        line-height: 1.1;
      }
      .brand-title {
        font-weight: 600;
      }
      .brand-sub {
        font-size: 11px;
        color: var(--fg-muted);
      }

      .filters {
        display: flex;
        gap: 0.4rem;
        align-items: center;
        min-width: 0;
        grid-row: 2;
        grid-column: 1 / -1;
        border-top: 1px solid var(--border-soft);
        padding-top: 0.55rem;
      }
      .filters > * {
        min-width: 0;
      }

      .search {
        position: relative;
        display: flex;
        align-items: center;
        gap: 0.35rem;
        flex: 1 1 220px;
        min-width: 0;
        border-radius: var(--radius-md);
        padding: 0 0.55rem;
        background: linear-gradient(
          180deg,
          color-mix(in oklab, var(--bg-surface) 94%, white 6%),
          var(--bg-surface)
        );
        border: 1px solid var(--border-soft);
        color: var(--fg-muted);
      }
      .search:focus-within {
        border-color: var(--border-focus);
        box-shadow: 0 0 0 3px var(--accent-ring);
      }
      .search-input {
        min-width: 0;
        flex: 1;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--fg-primary);
        font-size: 13px;
        padding: 0.45rem 0;
      }
      .search-input::placeholder {
        color: var(--fg-subtle);
      }
      .search .kbd {
        margin-left: 0.4rem;
      }

      .date {
        width: 8.25rem;
      }
      .filters .input,
      .filters .select {
        font-size: 12px;
      }
      .filters .select {
        width: 10rem;
      }
      .filters .select.author {
        width: 10rem;
      }
      .filters .input.file {
        width: 11rem;
      }

      .actions {
        display: flex;
        gap: 0.3rem;
        align-items: center;
      }
      .repo-switch {
        font-size: 12px;
        max-width: 9rem;
      }

      .nav {
        display: flex;
        min-width: 0;
        overflow-x: auto;
        white-space: nowrap;
        gap: 0.15rem;
        padding: 0;
      }
      .nav a {
        font-size: 12px;
        color: var(--fg-muted);
        text-decoration: none;
        padding: 0.3rem 0.65rem;
        border-radius: var(--radius-sm);
        transition:
          background 0.15s ease,
          color 0.15s ease;
      }
      .nav a:hover {
        background: var(--bg-elevated);
        color: var(--fg-primary);
      }
      .nav a.active {
        background: var(--bg-selected);
        color: var(--accent);
        font-weight: 600;
      }

      .search-mode {
        background: transparent;
        border: 0;
        padding: 0;
        cursor: pointer;
        color: var(--fg-muted);
        display: flex;
        align-items: center;
      }
      .search-mode:hover {
        color: var(--fg-primary);
      }
      .search.search-nl {
        border-color: var(--accent);
        box-shadow: 0 0 0 2px color-mix(in oklab, var(--accent) 20%, transparent);
      }
      .ai-pill {
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.04em;
        background: var(--accent);
        color: var(--accent-fg);
        padding: 1px 5px;
        border-radius: 4px;
      }

      .view-toggle {
        font-size: 11px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        padding: 0.35rem 0.6rem;
      }
      .star-link {
        font-size: 11px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        padding: 0.35rem 0.6rem;
        text-decoration: none;
      }
      .clear-filters {
        font-size: 11px;
        color: var(--danger);
        border-color: color-mix(in oklab, var(--danger) 24%, transparent);
      }

      .nl-chips {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.4rem;
        padding: 0.4rem 1rem;
        border-bottom: 1px solid var(--border-soft);
        background: var(--bg-surface);
        font-size: 11px;
      }
      .filter-chips {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.4rem;
        padding: 0 1rem 0.55rem;
        background: color-mix(in oklab, var(--bg-glass) 94%, transparent);
        font-size: 11px;
      }
      .chip-label {
        color: var(--fg-muted);
        margin-right: 0.2rem;
      }
      .chip {
        background: var(--bg-elevated);
        border: 1px solid var(--border-soft);
        padding: 2px 8px;
        border-radius: 999px;
        color: var(--fg-secondary);
      }
      button.chip {
        cursor: pointer;
        font-family: inherit;
      }
      .chip.active {
        display: inline-flex;
        gap: 0.35rem;
        align-items: center;
        border-color: color-mix(in oklab, var(--accent) 35%, var(--border-soft));
        color: var(--fg-primary);
      }
      .chip.active span {
        color: var(--fg-muted);
        font-weight: 700;
      }
      .chip.muted {
        font-style: italic;
        color: var(--fg-subtle);
      }
      .export-notice {
        padding: 0 1rem 0.55rem;
        font-size: 11px;
        color: var(--fg-secondary);
      }

      .filters-toggle {
        display: none;
      }
      .graph-toggle[aria-pressed='true'] {
        background: var(--accent-soft);
        color: var(--accent);
      }
      @media (max-width: 1100px) {
        .graph-toggle {
          display: none;
        }
      }
      @media (max-width: 1200px) {
        .toolbar {
          grid-template-columns: minmax(0, 1fr) auto;
        }
        .nav {
          grid-column: 1 / -1;
          grid-row: 2;
        }
        .filters {
          grid-row: 3;
        }
        .filters-toggle {
          display: inline-flex;
        }
        .filters:not(.sheet-open) .input {
          display: none;
        }
        .filters.sheet-open {
          flex-wrap: wrap;
        }
      }
      @media (max-width: 720px) {
        .toolbar {
          padding: 0.5rem;
          column-gap: 0.3rem;
        }
        .nav a {
          padding: 0.45rem 0.55rem;
        }
        .actions {
          flex-wrap: wrap;
          justify-content: flex-end;
        }
        .brand-text,
        .star-link,
        .filters:not(.sheet-open) .select {
          display: none;
        }
        .brand {
          align-self: start;
        }
        .filters.sheet-open {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        .filters.sheet-open > * {
          width: 100%;
        }
        .search,
        .file {
          grid-column: 1 / -1;
        }
        .repo-switch {
          max-width: 7rem;
        }
        .actions .btn {
          padding: 0.35rem;
        }
        .actions .btn-icon {
          width: 28px;
        }
      }
    `,
  ],
})
export class ToolbarComponent implements OnDestroy {
  readonly history = input(true);
  state = inject(UiStateService);
  theme = inject(ThemeService);
  private git = inject(GitService);

  @ViewChild('searchInput') searchEl?: ElementRef<HTMLInputElement>;

  searchValue = signal('');
  readonly filtersOpen = signal(false);
  readonly exporting = signal(false);
  // ponytail: also carries repo-switch failures; rename to `notice` if a third use appears.
  readonly exportNotice = signal<string | null>(null);
  readonly repos = signal<CheckoutsResponse>({ current: '', checkouts: [] });
  totalLabel = computed(() => {
    const t = this.state.total();
    if (!t) return '';
    return `${t.toLocaleString()} commits`;
  });
  themeLabel = computed(
    () => `Switch to ${this.theme.resolved() === 'light' ? 'dark' : 'light'} mode`,
  );
  searchPlaceholder = computed(() =>
    this.state.searchMode() === 'nl'
      ? 'Ask anything: "login bug last month", "payments by alice"…'
      : 'Search commits…',
  );
  searchModeTooltip = computed(() =>
    this.state.searchMode() === 'nl'
      ? 'Natural-language search active. Click to switch to literal search.'
      : 'Literal git-grep search. Click to switch to natural-language search.',
  );
  viewModeTooltip = computed(() =>
    this.state.viewMode() === 'grouped'
      ? 'Showing PR / feature groups. Click for flat list.'
      : 'Showing flat commit list. Click for PR / feature groups.',
  );
  branchOptions = computed(() => {
    const branches = this.state.branches();
    const local = branches.filter((b) => !isRemoteBranch(b));
    return local.length ? local : branches;
  });
  activeFilterCount = computed(() => {
    const f = this.state.filters();
    return [f.branch, f.author, f.since, f.until, f.file, f.search].filter(Boolean).length;
  });

  private debounce: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      // keep local input in sync with external resets
      const f = this.state.filters();
      if (!this.debounce) this.searchValue.set(f.search ?? '');
    });
    this.git
      .getCheckouts()
      .pipe(takeUntilDestroyed())
      .subscribe({
        next: (r) => Array.isArray(r?.checkouts) && this.repos.set(r),
        error: () => undefined, // older servers 404 this route: the switcher just stays hidden
      });
  }

  @HostListener('window:keydown', ['$event'])
  onKeydown(ev: KeyboardEvent) {
    if (this.history() && ev.key === '/' && !isTyping(ev.target)) {
      ev.preventDefault();
      queueMicrotask(() => this.searchEl?.nativeElement.focus());
    }
  }

  onSearchInput(value: string) {
    this.searchValue.set(value);
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.state.patchFilters({ search: value || undefined });
    }, 250);
  }

  ngOnDestroy() {
    if (this.debounce) clearTimeout(this.debounce);
  }

  onAuthor(v: string) {
    this.state.patchFilters({ author: v || undefined });
  }
  onBranch(v: string) {
    this.state.patchFilters({ branch: v || undefined });
  }
  onSince(v: string) {
    this.state.patchFilters({ since: v || undefined });
  }
  onUntil(v: string) {
    this.state.patchFilters({ until: v || undefined });
  }
  onFile(v: string) {
    this.state.patchFilters({ file: v || undefined });
  }

  toggleSearchMode() {
    const next = this.state.searchMode() === 'classic' ? 'nl' : 'classic';
    this.state.searchMode.set(next);
    if (next === 'classic') this.state.nlInterpretation.set(null);
    // Re-trigger query
    this.state.patchFilters({});
  }

  toggleViewMode() {
    const next = this.state.viewMode() === 'flat' ? 'grouped' : 'flat';
    this.state.viewMode.set(next);
    if (next === 'flat') this.state.focusedPrNumber.set(null);
  }

  clearFilters() {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    this.state.patchFilters({
      branch: undefined,
      author: undefined,
      since: undefined,
      until: undefined,
      file: undefined,
      search: undefined,
    });
    this.searchValue.set('');
  }

  exportCommits() {
    this.exporting.set(true);
    this.exportNotice.set(null);
    this.git.exportCommits(this.state.filters(), this.state.searchMode()).subscribe({
      next: (resp) => {
        this.exporting.set(false);
        const blob = resp.body;
        if (!blob) return;
        downloadBlob('commits.csv', blob);
        if (resp.headers.get('X-Export-Truncated') !== 'true') return;
        const total = Number(resp.headers.get('X-Total-Commits'));
        // ponytail: one CSV row per line (subjects are single-line), so count rows instead of
        // needing a server header; switch to an X-Exported-Commits header if rows ever span lines.
        void blob.text().then((csv) => {
          const exported = csv.split('\n').length - 1;
          this.exportNotice.set(
            `Export truncated: exported ${exported.toLocaleString()} of ${total.toLocaleString()} commits. Narrow the filters to export the rest.`,
          );
        });
      },
      error: () => {
        this.exporting.set(false);
        this.exportNotice.set('Export failed. Try again.');
      },
    });
  }

  onRepo(select: HTMLSelectElement) {
    const { current } = this.repos();
    if (select.value === current) return;
    const fail = (message?: string) => {
      select.value = current;
      this.exportNotice.set(message ?? 'Could not open that repository.');
    };
    this.git.openCheckout(select.value).subscribe({
      next: ({ url }) => (/^https?:\/\//i.test(url) ? this.navigate(url) : fail()),
      error: (err) => fail(err?.error?.error),
    });
  }

  /** Seam for specs: ES module exports and `window.location` can't be spied on in the browser. */
  navigate(url: string) {
    window.location.assign(url);
  }

  shortBranch(branch: string): string {
    return branch.startsWith('origin/') ? branch.slice('origin/'.length) : branch;
  }
}

function isRemoteBranch(branch: string): boolean {
  return branch.startsWith('origin/') || branch.includes('/origin/');
}
