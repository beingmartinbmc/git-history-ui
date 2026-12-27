import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { CodeSearchComponent } from './code-search.component';

describe('Code search', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  const visit = (query = '') => harness.navigateByUrl('/code' + query, CodeSearchComponent);
  const request = () => http.expectOne((r) => r.url === '/api/pickaxe');
  const page = { commits: [], page: 1, hasNext: false };

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([{ path: 'code', component: CodeSearchComponent }]),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    harness = await RouterTestingHarness.create();
  });
  afterEach(() => http.verify());

  it('waits for a pattern and resets page when a scope changes', async () => {
    const component = await visit();
    component.search();
    http.expectNone((r) => r.url === '/api/pickaxe');
    expect(harness.routeNativeElement?.querySelector('button')?.disabled).toBeTrue();
    await visit('?pattern=x&page=2');
    request().flush({ ...page, page: 2 });
    component.file = 'src/a b';
    component.pattern = ' x+y & z ';
    component.search();
    await harness.fixture.whenStable();
    const params = request();
    expect(params.request.params.get('pattern')).toBe(' x+y & z ');
    expect(params.request.params.get('file')).toBe('src/a b');
    expect(params.request.params.get('page')).toBe('1');
    expect(TestBed.inject(Router).url).not.toContain('page=2');
    params.flush(page);
  });

  it('restores a scoped regex from a URL and links to the commit and adjacent pages', async () => {
    const component = await visit(
      '?pattern=a%2Bb&mode=G&branch=topic&file=src&author=Ada&since=2026-01-01&until=2026-05-31&page=2&token=ignored',
    );
    const req = request();
    expect(component.loading()).toBeTrue();
    expect(req.request.params.toString()).toBe(
      'pattern=a%2Bb&mode=G&branch=topic&file=src&author=Ada&since=2026-01-01&until=2026-05-31&page=2&pageSize=25',
    );
    req.flush({
      commits: [
        { hash: 'abc12345', shortHash: 'abc1234', subject: 'change parser', author: 'Ada' },
      ],
      page: 2,
      hasNext: true,
    });
    harness.detectChanges();
    const links = Array.from(harness.routeNativeElement!.querySelectorAll('a')).map((a) => a.href);
    expect(links[0]).toContain('/?commit=abc12345');
    expect(links[1]).toContain('page=1');
    expect(links[2]).toContain('page=3');
    expect(links[2]).toContain('branch=topic');
    expect(component.loading()).toBeFalse();
  });

  it('cancels superseded requests and removes results on reset', async () => {
    await visit('?pattern=slow');
    const slow = request();
    const component = await visit('?pattern=new&mode=bad');
    expect(slow.cancelled).toBeTrue();
    expect(component.mode).toBe('S');
    request().flush(page);
    harness.detectChanges();
    expect(harness.routeNativeElement?.textContent).toContain('No matching commits');
    expect(harness.routeNativeElement?.querySelector('nav a')).toBeNull();
    await visit();
    expect(component.result()).toBeNull();
    expect(component.loading()).toBeFalse();
  });

  it('retries an unchanged query after failure', async () => {
    const component = await visit('?pattern=x&mode=S');
    request().flush({ error: 'Busy' }, { status: 503, statusText: 'Busy' });
    expect(component.error()).toBe('Busy');
    expect(component.loading()).toBeFalse();
    component.search();
    request().flush(page);
    expect(component.error()).toBe('');
    expect(component.result()).toEqual(page);
  });
});
