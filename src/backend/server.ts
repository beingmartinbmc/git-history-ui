import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { createHash, timingSafeEqual } from 'crypto';
import { createServer, type Server as HttpServer } from 'http';
import path from 'path';
import fs from 'fs';
import { GitService, NotARepositoryError, type Commit } from './gitService';
import { runNlSearch, type NlRanking, type NlSearchOptions } from './search/nlSearch';
import { buildCommitGroups } from './grouping/prGrouping';
import { getSnapshot } from './snapshot';
import { createLlmService, type LlmConfig, type LlmService } from './llm';
import { getCommitImpact } from './impact';
import { getFileBreakageAnalysis } from './breakage';
import { computeInsights } from './insights';
import { computeWrapped } from './wrapped';
import { AnnotationsStore } from './annotations';
import { SqliteIndex } from './cache/sqliteIndex';
import { createIndexBuildController } from './indexBuildController';
import { ResultCache } from './cache/resultCache';
import { RefWatcher } from './refWatcher';
import { GitQueueFullError } from './gitProcessQueue';
import type { InsightsBundle } from './aggregations';
import type { CommitGroup } from './grouping/prGrouping';
import type { WrappedStats } from './wrapped';
import { getRepositoryIdentity } from './repositoryIdentity';
import { checkoutId, listCheckouts, type Checkout } from './checkoutRegistry';
import {
  buildCommitReport,
  buildRangeReport,
  formatReportMarkdown,
  type InvestigationReport
} from './report';
import { parseDeepLink, serializeDeepLink } from '../deepLink';

export interface ServerOptions {
  port?: number;
  host?: string;
  file?: string;
  since?: string;
  author?: string;
  cwd?: string;
  llm?: LlmConfig;
  /** Inject a pre-built LLM service (escape hatch for tests). Overrides `llm`. */
  llmService?: LlmService;
  githubToken?: string;
  /** Token protecting UI and API traffic from non-loopback clients. */
  authToken?: string;
}

export interface BootResult {
  server: HttpServer;
  url: string;
  close: () => Promise<void>;
}

// Rows per commit export; larger histories are cut and flagged via X-Export-Truncated.
const EXPORT_COMMIT_LIMIT = 20_000;
const DEFAULT_PORT = 3000;
const MAX_CHILD_SERVERS = 8;
const DEFAULT_HOST = 'localhost';

export async function startServer(
  port: number = DEFAULT_PORT,
  host: string = DEFAULT_HOST,
  options: Partial<ServerOptions> = {}
): Promise<BootResult> {
  const cwd = options.cwd ?? process.cwd();
  const authToken = options.authToken ?? process.env.GIT_HISTORY_UI_TOKEN;
  if (!isLoopbackHost(host) && !authToken) {
    throw new Error('GIT_HISTORY_UI_TOKEN or --token is required for non-loopback hosts');
  }

  const gitService = new GitService(cwd);
  if (!(await gitService.verifyRepository())) {
    throw new NotARepositoryError();
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-origin' },
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'base-uri': ["'self'"],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'connect-src': ["'self'"]
        }
      }
    })
  );

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, req)) {
      res.status(403).json({ error: 'CORS not allowed' });
      return;
    }
    next();
  });

  app.use(
    cors({
      origin: true,
      methods: ['GET', 'POST', 'DELETE'],
      allowedHeaders: ['Content-Type', 'X-Requested-With', 'Authorization', 'X-Git-History-Token']
    })
  );
  app.use(requireAuth(authToken));

  app.use(
    compression({
      filter: (req, res) => {
        if (req.path === '/api/commits/stream') return false;
        return compression.filter(req, res);
      }
    })
  );
  app.use(express.json({ limit: '128kb' }));

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false
  });
  app.use('/api', apiLimiter);

  const llmService = options.llmService ?? createLlmService(options.llm);
  const aiLimiter = rateLimit({
    windowMs: 60_000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => !llmService.isAi
  });
  app.use(['/api/search', '/api/summarize-diff', '/api/explain-commit'], aiLimiter);
  const githubToken = options.githubToken ?? process.env.GITHUB_TOKEN;
  const annotations = new AnnotationsStore(cwd);
  const sqliteIndex = new SqliteIndex(
    cwd,
    (args) => gitService.runRaw(args, { maxBuffer: 256 * 1024 * 1024 }),
    (args, onChunk, streamOpts) => gitService.streamRaw(args, onChunk, streamOpts)
  );
  const indexBuild = createIndexBuildController(sqliteIndex);
  const insightsCache = new ResultCache<InsightsBundle>(15_000);
  const groupsCache = new ResultCache<CommitGroup[]>(15_000);
  const wrappedCache = new ResultCache<WrappedStats>(30_000);
  const nlRankCache = new ResultCache<NlRanking>(300_000, 50);
  const staticDir = path.join(__dirname, '../../build/frontend');
  const indexFile = path.join(staticDir, 'index.html');
  const hasFrontendBuild = fs.existsSync(indexFile);

  if (hasFrontendBuild) {
    app.use(express.static(staticDir, { etag: true, maxAge: '1h' }));
  }

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', uptime: process.uptime(), pid: process.pid });
  });

  app.get('/api/version', (_req, res) => {
    res.json({
      name: 'git-history-ui',
      version: pkgVersion(),
      llm: { provider: llmService.name, isAi: llmService.isAi },
      githubEnrichment: !!githubToken,
      sqliteAvailable: SqliteIndex.isAvailable()
    });
  });

  app.get(
    '/api/repository',
    wrap(async (_req, res) => {
      res.json(await getRepositoryIdentity(gitService));
    })
  );

  // Repo switcher: other remembered clones are served by child servers owned by this one, so
  // the browser only ever gets ids and URLs, never filesystem paths.
  const children = new Map<string, Promise<BootResult>>();
  const currentId = checkoutId(cwd);
  app.get('/api/checkouts', (_req, res) => {
    const known: Array<Pick<Checkout, 'id' | 'name'> & { lastOpened?: string }> = listCheckouts();
    if (!known.some((c) => c.id === currentId)) {
      known.unshift({ id: currentId, name: path.basename(path.resolve(cwd)) });
    }
    res.json({
      current: currentId,
      checkouts: known.map((c) => ({
        id: c.id,
        name: c.name,
        lastOpened: c.lastOpened ?? null,
        current: c.id === currentId
      }))
    });
  });
  app.post(
    '/api/checkouts/:id/open',
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const origin = `${req.protocol}://${req.get('host') ?? ''}`;
      if (id === currentId) {
        res.json({ url: origin });
        return;
      }
      const target = listCheckouts().find((c) => c.id === id);
      if (!target) {
        res.status(404).json({ error: 'Unknown checkout' });
        return;
      }
      let child = children.get(id);
      if (!child) {
        if (children.size >= MAX_CHILD_SERVERS) {
          res.status(429).json({ error: 'Too many open checkouts' });
          return;
        }
        child = startServer(0, host, {
          cwd: target.path,
          llm: options.llm,
          githubToken: options.githubToken,
          authToken
        });
        children.set(id, child);
        child.catch(() => children.delete(id)); // a failed start must not be cached
      }
      const port = new URL((await child).url).port;
      // Same hostname the client reached us on, different port.
      res.json({ url: `${req.protocol}://${hostHeaderName(req.get('host'))}:${port}` });
    })
  );

  app.get(
    '/api/index/stats',
    wrap(async (_req, res) => {
      res.json(await indexBuild.status());
    })
  );

  app.get(
    '/api/index/status',
    wrap(async (_req, res) => {
      res.json(await indexBuild.status());
    })
  );

  app.post(
    '/api/index/build',
    wrap(async (req, res) => {
      const wait = booleanParam(req.query.wait, false);
      const status = wait ? await indexBuild.buildAndWait() : await indexBuild.start();
      res.status(status.running && !wait ? 202 : 200).json(status);
    })
  );

  app.post(
    '/api/index/rebuild',
    wrap(async (_req, res) => {
      const status = await indexBuild.start(true);
      res.status(202).json(status);
    })
  );

  app.post(
    '/api/index/cancel',
    wrap(async (_req, res) => {
      res.json(await indexBuild.cancel());
    })
  );

  app.get('/api/commits/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (event: string, data: unknown) => {
      if (cancelled) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const controller = new AbortController();
    let cancelled = false;
    res.on('close', () => {
      cancelled = true;
      controller.abort();
    });

    (async () => {
      try {
        const options = commitOptionsFromQuery(req.query, 100);
        const page = Math.max(1, options.page || 1);
        const pageSize = clampNumber(options.pageSize || 100, 1, 500);
        const skip = (page - 1) * pageSize;
        const streamOptions = { ...options, page, pageSize };

        let emitted = 0;
        let hasNext = false;
        for await (const commit of gitService.streamCommits(streamOptions, {
          signal: controller.signal
        })) {
          if (cancelled) break;
          if (emitted >= pageSize) {
            hasNext = true;
            break;
          }
          send('commit', commit);
          emitted++;
          // Yield to the event loop occasionally so large pages don't block heartbeats.
          if (emitted % 50 === 0) await new Promise((r) => setImmediate(r));
        }

        if (!cancelled) {
          const total = hasNext
            ? await gitService.countCommits(streamOptions, { signal: controller.signal })
            : emitted === 0 && page > 1
              ? await gitService.countCommits(streamOptions, { signal: controller.signal })
              : skip + emitted;
          send('done', {
            total,
            page,
            pageSize,
            totalPages: Math.max(1, Math.ceil(total / pageSize)),
            hasNext,
            hasPrevious: page > 1
          });
          res.end();
        }
      } catch (err) {
        if (cancelled) return;
        send('error', { message: err instanceof Error ? err.message : 'stream error' });
        res.end();
      }
    })();
  });

  // Live ref watcher: pushes SSE events when .git/refs change
  const refWatcher = new RefWatcher(cwd);
  const sseClients = new Set<import('http').ServerResponse>();
  refWatcher.on('change', () => {
    gitService.clearCaches();
    insightsCache.clear();
    groupsCache.clear();
    wrappedCache.clear();
    nlRankCache.clear();
    sqliteIndex.invalidate();
    const payload = `event: new-commits\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const client of sseClients) {
      client.write(payload);
    }
  });
  refWatcher.start();

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    sseClients.add(res);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 30_000);
    req.on('close', () => {
      sseClients.delete(res);
      clearInterval(heartbeat);
    });
  });

  app.get(
    '/api/commits',
    wrap(async (req, res) => {
      const signal = requestAbortSignal(req);
      const result = await gitService.getCommits(commitOptionsFromQuery(req.query, 25), { signal });
      res.json(result);
    })
  );

  app.get(
    '/api/report/:hash',
    wrap(async (req, res) => {
      const report = await buildCommitReport(gitService, req.params.hash, requestAbortSignal(req));
      sendReport(res, report, stringParam(req.query.format));
    })
  );

  app.get(
    '/api/report',
    wrap(async (req, res) => {
      const from = stringParam(req.query.from);
      const to = stringParam(req.query.to);
      if (!from || !to) {
        res.status(400).json({ error: 'from and to query params are required' });
        return;
      }
      const report = await buildRangeReport(gitService, from, to, requestAbortSignal(req));
      sendReport(res, report, stringParam(req.query.format));
    })
  );

  app.get(
    '/api/commit/:hash',
    wrap(async (req, res) => {
      const commit = await gitService.getCommit(req.params.hash);
      res.json(commit);
    })
  );

  app.get(
    '/api/diff/:hash',
    wrap(async (req, res) => {
      const diff = await gitService.getDiff(req.params.hash, { signal: requestAbortSignal(req) });
      res.json(diff);
    })
  );

  app.get(
    '/api/diff',
    wrap(async (req, res) => {
      const from = stringParam(req.query.from);
      const to = stringParam(req.query.to);
      if (!from || !to) {
        res.status(400).json({ error: 'from and to query params are required' });
        return;
      }
      const diff = await gitService.getRangeDiff(from, to, { signal: requestAbortSignal(req) });
      res.json(diff);
    })
  );

  // Lazy diff: file metadata via Git raw status and numstat (no patch parsing)
  app.get(
    '/api/diff/:hash/files',
    wrap(async (req, res) => {
      res.json(
        diffFilesPayload(
          await gitService.getDiffMeta(req.params.hash, { signal: requestAbortSignal(req) })
        )
      );
    })
  );

  // Lazy range diff (Timeline / Compare): file list first, then one file's patch on demand.
  app.get(
    '/api/range-diff/files',
    wrap(async (req, res) => {
      const from = stringParam(req.query.from);
      const to = stringParam(req.query.to);
      if (!from || !to) {
        res.status(400).json({ error: 'from and to query params are required' });
        return;
      }
      res.json(
        diffFilesPayload(
          await gitService.getRangeDiffMeta(from, to, { signal: requestAbortSignal(req) })
        )
      );
    })
  );

  app.get(
    '/api/range-diff/file',
    wrap(async (req, res) => {
      const from = stringParam(req.query.from);
      const to = stringParam(req.query.to);
      const filePath = stringParam(req.query.path);
      if (!from || !to || !filePath) {
        res.status(400).json({ error: 'from, to and path query params are required' });
        return;
      }
      const match = await gitService.getRangeDiffForFile(from, to, filePath, {
        signal: requestAbortSignal(req)
      });
      if (!match) {
        res.status(404).json({ error: 'file not found in diff' });
        return;
      }
      res.json(match);
    })
  );

  // Lazy diff: full patch for a single file only (scoped git diff -- path)
  app.get(
    '/api/diff/:hash/file',
    wrap(async (req, res) => {
      const filePath = stringParam(req.query.path);
      if (!filePath) {
        res.status(400).json({ error: 'path query param is required' });
        return;
      }
      const match = await gitService.getDiffForFile(req.params.hash, filePath, {
        signal: requestAbortSignal(req)
      });
      if (!match) {
        res.status(404).json({ error: 'file not found in diff' });
        return;
      }
      res.json(match);
    })
  );

  /**
   * One NL pipeline for every caller. A fresh SQLite index only supplies candidates (author/date
   * filters and HEAD scope included); branch/file scopes and a stale index use git, as before.
   */
  async function searchNl(options: Omit<NlSearchOptions, 'index' | 'rankCache'>) {
    const needsGit = !!(options.branch || options.file);
    const stats = await sqliteIndex.stats().catch(() => ({ available: false, total: 0 }));
    const indexFresh =
      !needsGit &&
      stats.available &&
      stats.total > 0 &&
      (await sqliteIndex.isFresh().catch(() => false));
    if (!indexFresh && !needsGit && stats.available && 'builtAt' in stats && stats.builtAt) {
      void indexBuild.start(true).catch(() => undefined);
    }
    return runNlSearch(gitService, llmService, {
      ...options,
      index: indexFresh ? sqliteIndex : undefined,
      rankCache: nlRankCache
    });
  }

  /** Every ranked NL result (up to the candidate cap) for export; `total` counts all matches. */
  async function exportNlCommits(
    opts: import('./gitService').GitOptions,
    signal: AbortSignal
  ): Promise<{ commits: Commit[]; total: number }> {
    const commits: Commit[] = [];
    let total = 0;
    for (let page = 1; ; page++) {
      const r = await searchNl({
        query: opts.search!,
        branch: opts.branch,
        file: opts.file,
        author: opts.author,
        since: opts.since,
        until: opts.until,
        page,
        pageSize: 500,
        candidateCap: 1000,
        signal
      });
      commits.push(...r.commits);
      total = r.availableTotal;
      if (!r.hasNext) return { commits, total };
    }
  }

  app.get(
    '/api/search',
    wrap(async (req, res) => {
      const q = stringParam(req.query.q ?? req.query.query);
      if (!q) {
        res.status(400).json({ error: 'q query param is required' });
        return;
      }
      const page = numberParam(req.query.page, 1);
      const pageSize = clampNumber(numberParam(req.query.pageSize, 25), 1, 500);
      const author = stringParam(req.query.author);
      const since = stringParam(req.query.since);
      const until = stringParam(req.query.until);
      const branch = stringParam(req.query.branch);
      const file = stringParam(req.query.file);
      const result = await searchNl({
        query: q,
        branch,
        file,
        author,
        since,
        until,
        page,
        pageSize,
        signal: requestAbortSignal(req)
      });
      res.json(result);
    })
  );

  app.get(
    '/api/groups',
    wrap(async (req, res) => {
      const since = stringParam(req.query.since);
      const until = stringParam(req.query.until);
      const author = stringParam(req.query.author);
      const branch = stringParam(req.query.branch);
      const maxCommits = clampNumber(numberParam(req.query.maxCommits, 1000), 1, 5000);
      const cacheKey = ResultCache.key({ since, until, author, branch, maxCommits });
      const groups = await groupsCache.getOrCompute(cacheKey, () =>
        buildCommitGroups(gitService, { since, until, author, branch, githubToken, maxCommits })
      );
      res.json(groups);
    })
  );

  app.get(
    '/api/snapshot',
    wrap(async (req, res) => {
      const at = stringParam(req.query.at);
      if (!at) {
        res.status(400).json({ error: 'at query param is required' });
        return;
      }
      const snap = await getSnapshot(gitService, at, { signal: requestAbortSignal(req) });
      res.json(snap);
    })
  );

  app.get(
    '/api/file-history',
    wrap(async (req, res) => {
      const file = stringParam(req.query.file);
      if (!file) {
        res.status(400).json({ error: 'file query param is required' });
        return;
      }
      res.json(
        await gitService.getFileHistory(
          file,
          numberParam(req.query.page, 1),
          numberParam(req.query.pageSize, 100),
          { signal: requestAbortSignal(req) }
        )
      );
    })
  );

  app.get(
    '/api/file-stats',
    wrap(async (req, res) => {
      const file = stringParam(req.query.file);
      if (!file) {
        res.status(400).json({ error: 'file query param is required' });
        return;
      }
      const stats = await gitService.getFileStats(file);
      res.json(stats);
    })
  );

  app.get(
    '/api/impact/:hash',
    wrap(async (req, res) => {
      const impact = await getCommitImpact(gitService, req.params.hash, {
        signal: requestAbortSignal(req)
      });
      res.json(impact);
    })
  );

  app.get(
    '/api/breakage',
    wrap(async (req, res) => {
      const file = stringParam(req.query.file);
      if (!file) {
        res.status(400).json({ error: 'file query param is required' });
        return;
      }
      const limit = clampNumber(numberParam(req.query.limit, 200), 1, 1000);
      const analysis = await getFileBreakageAnalysis(gitService, file, {
        limit,
        signal: requestAbortSignal(req)
      });
      res.json(analysis);
    })
  );

  // Shared by the GET and export routes. Results are shared between concurrent
  // requests, so one client disconnecting must not abort the computation; the
  // git timeout is the backstop.
  const loadInsights = (query: Request['query']) => {
    const since = stringParam(query.since);
    const until = stringParam(query.until);
    const branch = stringParam(query.branch);
    const maxCommits = clampNumber(numberParam(query.maxCommits, 5000), 1, 20_000);
    const cacheKey = ResultCache.key({ since, until, branch, maxCommits });
    return insightsCache.getOrCompute(cacheKey, () =>
      computeInsights(gitService, { since, until, branch, maxCommits })
    );
  };
  const loadWrapped = (query: Request['query']) => {
    const yearParam = numberParam(query.year, 0);
    const year = yearParam > 0 ? yearParam : undefined;
    const since = stringParam(query.since);
    const until = stringParam(query.until);
    const branch = stringParam(query.branch);
    const author = stringParam(query.author);
    const maxCommits = clampNumber(numberParam(query.maxCommits, 5000), 1, 20_000);
    const cacheKey = ResultCache.key({ year, since, until, branch, author, maxCommits });
    return wrappedCache.getOrCompute(cacheKey, () =>
      computeWrapped(gitService, { year, since, until, branch, author, maxCommits })
    );
  };

  app.get(
    '/api/insights',
    wrap(async (req, res) => {
      res.json(await loadInsights(req.query));
    })
  );

  app.get(
    '/api/wrapped',
    wrap(async (req, res) => {
      res.json(await loadWrapped(req.query));
    })
  );

  app.post(
    '/api/summarize-diff',
    wrap(async (req, res) => {
      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      if (!text) {
        res.status(400).json({ error: 'text body field is required' });
        return;
      }
      const llm = llmService;
      if (!llm.isAi) {
        res
          .status(503)
          .json({ error: 'No AI provider configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY.' });
        return;
      }
      const summary = await llm.summarize(text, {
        hint: 'Summarize this code diff in 2-3 concise markdown bullets for a developer skimming the change.',
        maxTokens: 500,
        signal: requestAbortSignal(req)
      });
      res.json({ summary, provider: llm.name });
    })
  );

  app.post(
    '/api/explain-commit/:hash',
    wrap(async (req, res) => {
      const llm = llmService;
      if (!llm.isAi) {
        res
          .status(503)
          .json({ error: 'No AI provider configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY.' });
        return;
      }
      const signal = requestAbortSignal(req);
      const commit = await gitService.getCommit(req.params.hash, { signal });
      const diff = await gitService.getDiffMeta(req.params.hash, { signal });
      const text = [
        `Subject: ${commit.subject}`,
        commit.body ? `Body:\n${commit.body}` : '',
        'Changed files:',
        ...diff.files.slice(0, 25).map((f) => `- ${f.file} (+${f.additions} -${f.deletions})`)
      ]
        .filter(Boolean)
        .join('\n');
      const summary = await llm.summarize(text, {
        hint: 'Explain this commit in concise markdown. Use exactly these sections: "What changed" and "Why reviewers should care". Keep the answer under 220 words and finish with a complete sentence.',
        maxTokens: 900,
        signal
      });
      res.json({ summary, provider: llm.name });
    })
  );

  app.get(
    '/api/annotations/:hash',
    wrap(async (req, res) => {
      const list = await annotations.list(req.params.hash);
      res.json(list);
    })
  );

  app.post(
    '/api/annotations/:hash',
    wrap(async (req, res) => {
      const author = sanitizeAnnotationAuthor(req.body?.author);
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      if (!body) {
        res.status(400).json({ error: 'body is required' });
        return;
      }
      if (body.length > 5000) {
        res.status(413).json({ error: 'comment too long' });
        return;
      }
      const created = await annotations.add(req.params.hash, { author, body });
      res.status(201).json(created);
    })
  );

  app.delete(
    '/api/annotations/:hash/:id',
    wrap(async (req, res) => {
      const ok = await annotations.remove(req.params.hash, req.params.id);
      res.status(ok ? 204 : 404).end();
    })
  );

  /** Generate a credential-free, clone-location-independent protocol URL. */
  app.post(
    '/api/share',
    wrap(async (req, res) => {
      const state = req.body?.viewState;
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        res.status(400).json({ error: 'viewState body field is required' });
        return;
      }
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(state as Record<string, unknown>)) {
        if (v === null || v === undefined || v === '') continue;
        if (typeof v === 'object') {
          res.status(400).json({ error: 'viewState values must be scalar' });
          return;
        }
        params.set(k, String(v));
      }
      const repository = await getRepositoryIdentity(gitService);
      if (!repository.remoteUrl) {
        res.status(422).json({ error: 'A GitHub or GitLab origin remote is required' });
        return;
      }
      params.set('repo', repository.remoteUrl);
      params.set('v', '1');
      if (!params.has('view')) params.set('view', 'history');
      const parsed = parseDeepLink(`git-history-ui://open?${params.toString()}`);
      if (!parsed?.repo) {
        res.status(400).json({ error: 'Invalid portable view state' });
        return;
      }
      const url = serializeDeepLink(parsed);
      res.status(201).json({ url, expiresAt: null, mode: 'portable' });
    })
  );

  app.get(
    '/api/blame',
    wrap(async (req, res) => {
      const file = stringParam(req.query.file);
      if (!file) {
        res.status(400).json({ error: 'file query param is required' });
        return;
      }
      const blame = await gitService.getBlame(file);
      res.json(blame);
    })
  );

  // Pickaxe: search for code content changes (git log -S/-G)
  app.get(
    '/api/pickaxe',
    wrap(async (req, res) => {
      const pattern = stringParam(req.query.pattern);
      if (!pattern) {
        res.status(400).json({ error: 'pattern query param is required' });
        return;
      }
      const mode = stringParam(req.query.mode) === 'G' ? 'G' : 'S';
      const result = await gitService.pickaxeSearch(pattern, {
        mode,
        page: numberParam(req.query.page, 1),
        pageSize: numberParam(req.query.pageSize, 100),
        author: stringParam(req.query.author),
        since: stringParam(req.query.since),
        until: stringParam(req.query.until),
        file: stringParam(req.query.file),
        branch: stringParam(req.query.branch),
        signal: requestAbortSignal(req)
      });
      res.json(result);
    })
  );

  // Stash explorer
  app.get(
    '/api/stashes',
    wrap(async (req, res) => {
      const stashes = await gitService.getStashes({ signal: requestAbortSignal(req) });
      res.json(stashes);
    })
  );

  // Reflog explorer
  app.get(
    '/api/reflog',
    wrap(async (req, res) => {
      const limit = clampNumber(numberParam(req.query.limit, 50), 1, 200);
      const entries = await gitService.getReflog(limit, { signal: requestAbortSignal(req) });
      res.json(entries);
    })
  );

  // Export endpoints
  app.get(
    '/api/export/commits',
    wrap(async (req, res) => {
      const format = stringParam(req.query.format) === 'csv' ? 'csv' : 'json';
      const signal = requestAbortSignal(req);
      const opts = commitOptionsFromQuery(req.query, 500);
      // Export what the UI shows: NL mode exports the ranked NL results, not a git grep.
      const result =
        stringParam(req.query.searchMode) === 'nl' && opts.search
          ? await exportNlCommits(opts, signal)
          : await gitService.getCommits(
              { ...opts, page: 1, pageSize: EXPORT_COMMIT_LIMIT },
              { signal }
            );
      res.setHeader('X-Total-Commits', String(result.total));
      res.setHeader('X-Export-Truncated', String(result.total > result.commits.length));
      if (format === 'csv') {
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=commits.csv');
        const header = 'hash,shortHash,author,authorEmail,date,subject\n';
        const rows = result.commits.map(
          (c) =>
            `${c.hash},${c.shortHash},${csvEscape(c.author)},${csvEscape(c.authorEmail)},${c.date},${csvEscape(c.subject)}`
        );
        res.send(header + rows.join('\n'));
      } else {
        res.setHeader('Content-Disposition', 'attachment; filename=commits.json');
        res.json(result.commits);
      }
    })
  );

  app.get(
    '/api/export/insights',
    wrap(async (req, res) => {
      const bundle = await loadInsights(req.query);
      res.setHeader('Content-Disposition', 'attachment; filename=insights.json');
      res.json(bundle);
    })
  );

  app.get(
    '/api/export/wrapped',
    wrap(async (req, res) => {
      const wrapped = await loadWrapped(req.query);
      res.setHeader('Content-Disposition', 'attachment; filename=wrapped.json');
      res.json(wrapped);
    })
  );

  // Presets API (expose CLI presets to the UI)
  app.get(
    '/api/presets',
    wrap(async (_req, res) => {
      const { PresetsStore } = await import('./presets');
      const store = new PresetsStore();
      res.json(await store.list());
    })
  );

  app.post(
    '/api/presets/:name',
    wrap(async (req, res) => {
      const name = req.params.name;
      if (!name || name.length > 50) {
        res.status(400).json({ error: 'invalid preset name' });
        return;
      }
      const { PresetsStore } = await import('./presets');
      const store = new PresetsStore();
      await store.save(name, req.body ?? {});
      res.status(201).json({ name });
    })
  );

  app.delete(
    '/api/presets/:name',
    wrap(async (req, res) => {
      const { PresetsStore } = await import('./presets');
      const store = new PresetsStore();
      const ok = await store.delete(req.params.name);
      res.status(ok ? 204 : 404).end();
    })
  );

  app.get(
    '/api/tags',
    wrap(async (_req, res) => res.json(await gitService.getTags()))
  );
  app.get(
    '/api/branches',
    wrap(async (_req, res) => res.json(await gitService.getBranches()))
  );
  app.get(
    '/api/authors',
    wrap(async (req, res) =>
      res.json(await gitService.getAuthors({ signal: requestAbortSignal(req) }))
    )
  );
  app.get(
    '/api/authors/details',
    wrap(async (req, res) =>
      res.json(await gitService.getAuthorIdentities({ signal: requestAbortSignal(req) }))
    )
  );

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'Not Found' });
  });

  app.get('*', (_req, res) => {
    if (!hasFrontendBuild) {
      res.status(404).json({ error: 'Frontend build not found. Run npm run build.' });
      return;
    }
    res.sendFile(indexFile);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.destroyed) return; // A cancelled request has no client left to receive an error.
    if (err instanceof NotARepositoryError) {
      res.status(400).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    const safeMessage = sanitizeErrorMessage(message);
    const status = httpStatusForError(safeMessage, err);
    if (status >= 500) console.error('API error:', safeMessage);
    res.status(status).json({ error: safeMessage });
  });

  const httpServer = createServer(app);

  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    refWatcher.stop();
    await indexBuild.cancel().catch(() => undefined);
    sqliteIndex.close();
    throw err;
  }

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  const url = `http://${displayHost}:${actualPort}`;
  const close = async (): Promise<void> => {
    await Promise.all(
      [...children.values()].map((child) => child.then((c) => c.close()).catch(() => undefined))
    );
    refWatcher.stop();
    await indexBuild.cancel().catch(() => undefined);
    sqliteIndex.close();
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    await new Promise<void>((resolve) => {
      let resolved = false;
      const finish = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      httpServer.close(() => finish());
      // Force-close lingering connections after a grace period
      setTimeout(() => {
        if (typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
        finish();
      }, 5_000).unref();
    });
  };

  return { server: httpServer, url, close };
}

function sendReport(res: Response, report: InvestigationReport, format: string | undefined): void {
  if (!format || format === 'json') {
    res.json(report);
    return;
  }
  if (format === 'markdown') {
    res.type('text/markdown').send(formatReportMarkdown(report));
    return;
  }
  res.status(400).json({ error: 'format must be json or markdown' });
}

function diffFilesPayload<T>(meta: { files: T[]; totalLines: number }) {
  return {
    files: meta.files,
    totalLines: meta.totalLines,
    isLarge: meta.totalLines > 5000 || meta.files.length > 50
  };
}

function wrap(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

function isAllowedOrigin(origin: string, req: Request): boolean {
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  const host = req.get('host');
  return !!host && origin === `${req.protocol}://${host}`;
}

function requireAuth(token: string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    // A loopback socket alone is not enough: a DNS-rebound page also arrives on
    // 127.0.0.1, but its Host header still names the attacker's domain.
    if (isLoopbackRequest(req) && isLoopbackHost(hostHeaderName(req.get('host')))) {
      next();
      return;
    }
    const supplied = authTokenFromRequest(req);
    if (token && supplied && safeTokenEqual(supplied, token)) {
      next();
      return;
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="git-history-ui"');
    res.status(401).json({ error: 'Unauthorized' });
  };
}

function hostHeaderName(host = ''): string {
  return host.replace(/:\d+$/, '');
}

function safeTokenEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function authTokenFromRequest(req: Request): string | undefined {
  const authorization = req.headers.authorization;
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer;
  const basic = authorization?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic) {
    const decoded = Buffer.from(basic, 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator >= 0) return decoded.slice(separator + 1);
  }
  const header = req.headers['x-git-history-token'];
  if (typeof header === 'string') return header;
  if (Array.isArray(header)) return header[0];
  return undefined;
}

function isLoopbackRequest(req: Request): boolean {
  const ip = req.ip || req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function commitOptionsFromQuery(
  query: Request['query'],
  defaultPageSize: number
): import('./gitService').GitOptions {
  return {
    author: stringParam(query.author),
    since: stringParam(query.since),
    until: stringParam(query.until),
    file: stringParam(query.file),
    search: stringParam(query.search ?? query.q),
    branch: stringParam(query.branch),
    page: numberParam(query.page, 1),
    pageSize: clampNumber(numberParam(query.pageSize, defaultPageSize), 1, 500)
  };
}

function stringParam(v: unknown): string | undefined {
  if (typeof v === 'string' && v.length > 0) return v;
  return undefined;
}

function numberParam(v: unknown, fallback: number): number {
  const n = typeof v === 'string' ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function booleanParam(v: unknown, fallback: boolean): boolean {
  if (typeof v !== 'string') return fallback;
  return v === '1' || v.toLowerCase() === 'true';
}

function sanitizeAnnotationAuthor(value: unknown): string {
  if (typeof value !== 'string') return 'anonymous';
  const cleaned = Array.from(value)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim();
  return cleaned.slice(0, 80) || 'anonymous';
}

function httpStatusForError(message: string, err?: unknown): number {
  if (err instanceof GitQueueFullError) return 503;
  const typedErr = err as { status?: unknown; statusCode?: unknown } | undefined;
  const explicitStatus =
    err && typeof err === 'object' ? Number(typedErr?.status ?? typedErr?.statusCode) : 0;
  if (Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus < 600) {
    return explicitStatus;
  }
  const m = message.toLowerCase();
  if (/timed out/.test(m)) return 504;
  if (/maxbuffer/.test(m)) return 413;
  if (
    /invalid (commit )?hash|invalid branch|invalid ref|invalid path|invalid date|invalid preset|invalid search pattern|invalid regex/.test(
      m
    )
  )
    return 400;
  if (
    /unknown revision|bad object|not a valid object|ambiguous argument|path .+ does not exist|commit not found/.test(
      m
    )
  )
    return 404;
  return 500;
}

function sanitizeErrorMessage(message: string): string {
  return message.replace(
    /'([^']+)' is outside repository at '[^']+'/g,
    "'$1' is outside repository"
  );
}

// On Node 20+ `req` emits 'close' as soon as the body is consumed, which aborted
// every POST immediately. An unfinished response closing is the real disconnect.
function requestAbortSignal(req: Request): AbortSignal {
  const controller = new AbortController();
  req.res?.on('close', () => {
    if (!req.res?.writableFinished) controller.abort();
  });
  return controller.signal;
}

function csvEscape(value: string): string {
  const safe = /^\s*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[,"\n\r]/.test(safe)) return '"' + safe.replace(/"/g, '""') + '"';
  return safe;
}

function pkgVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8');
    return (JSON.parse(raw) as { version: string }).version;
  } catch {
    /* istanbul ignore next -- only triggers when package.json is unreadable; verified manually */
    return '0.0.0';
  }
}

/* istanbul ignore next -- bootstrap path; covered by the spawned-process cli.test.ts */
if (require.main === module) {
  const port = parseInt(process.env.PORT || '', 10) || DEFAULT_PORT;
  const host = process.env.HOST || DEFAULT_HOST;
  startServer(port, host)
    .then(({ url, close }) => {
      console.log(`git-history-ui listening on ${url}`);
      const shutdown = (sig: string) => {
        console.log(`\nReceived ${sig}, shutting down...`);
        close().then(() => process.exit(0));
        setTimeout(() => process.exit(1), 10_000).unref();
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
