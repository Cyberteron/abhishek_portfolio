import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { INITIAL_SITE_DATA } from './src/data/initialData.ts';
import type { SiteData, PageId } from './src/types/index.ts';
import {
  parsePathnamePage,
  parseBookSlugFromPath,
  getSeoMetadata,
  generateSchemaGraph,
  generateRobotsTxt,
  generateSitemapXml,
  generateLlmsTxt,
  generateCrawlerNoscriptHtml,
} from './src/utils/seoData.ts';
import { isStudioWriteRequestAllowed } from './src/utils/editorAccess.ts';
import { parseRasterImageDataUrl } from './src/utils/imageUpload.ts';
import { normalizeAuthorKnowledgeFields } from './src/utils/authorData.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const PROJECT_DATA_PATH = path.join(__dirname, 'src', 'data', 'siteContent.json');
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
const DATA_CACHE_PATH = '/tmp/author_site_data_v1.json';

function normalizeServerSiteData(parsed: Partial<SiteData>): SiteData {
  return {
    ...INITIAL_SITE_DATA,
    ...parsed,
    author: normalizeAuthorKnowledgeFields(parsed.author),
    contactSettings: parsed.contactSettings
      ? { ...INITIAL_SITE_DATA.contactSettings, ...parsed.contactSettings }
      : INITIAL_SITE_DATA.contactSettings,
    pageCopy: {
      ...(INITIAL_SITE_DATA.pageCopy || {}),
      ...(parsed.pageCopy && typeof parsed.pageCopy === 'object' ? parsed.pageCopy : {}),
    },
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
  };
}

function readSiteDataFile(filePath: string): SiteData | null {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<SiteData>;
      if (parsed && parsed.author && Array.isArray(parsed.books)) {
        return normalizeServerSiteData(parsed);
      }
    }
  } catch {
    // ignore corrupt cache read
  }
  return null;
}

function loadServerSiteData(): SiteData {
  const projectData = readSiteDataFile(PROJECT_DATA_PATH);
  const tmpData = readSiteDataFile(DATA_CACHE_PATH);

  if (projectData && tmpData) {
    return (tmpData.updatedAt ?? 0) > (projectData.updatedAt ?? 0) ? tmpData : projectData;
  }
  return projectData || tmpData || INITIAL_SITE_DATA;
}

function saveServerSiteData(data: SiteData): void {
  const serialized = JSON.stringify(data, null, 2);
  try {
    fs.mkdirSync(path.dirname(PROJECT_DATA_PATH), { recursive: true });
    fs.writeFileSync(PROJECT_DATA_PATH, serialized, 'utf-8');
  } catch {
    // ignore read-only project fs in production containers
  }
  try {
    fs.writeFileSync(DATA_CACHE_PATH, serialized, 'utf-8');
  } catch {
    // ignore non-fatal cache write errors
  }
}

function resolveBaseUrl(req: express.Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sendCompressed(
  req: express.Request,
  res: express.Response,
  statusCode: number,
  contentType: string,
  body: string,
  cacheControl?: string
): void {
  res.status(statusCode);
  res.setHeader('Content-Type', contentType);
  if (cacheControl) {
    res.setHeader('Cache-Control', cacheControl);
  }
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (body.length > 1024 && /\bgzip\b/i.test(acceptEncoding)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.send(gzipSync(Buffer.from(body, 'utf-8')));
    return;
  }
  res.send(body);
}

function injectRouteSeoIntoHtml(
  html: string,
  siteData: SiteData,
  activePage: PageId,
  baseUrl: string,
  focusedBookId?: string,
  isNotFound = false
): string {
  const meta = getSeoMetadata(siteData, activePage, baseUrl, focusedBookId);
  const authorImage =
    meta.ogImage ||
    (siteData.author.photoUrl?.startsWith('http')
      ? siteData.author.photoUrl
      : `${baseUrl}${siteData.author.photoUrl || '/src/assets/images/author_portrait_1793976661045.jpg'}`);
  const imageAlt = meta.ogImageAlt || meta.title;
  const schemaGraph = generateSchemaGraph(siteData, baseUrl, activePage, focusedBookId);
  const schemaJson = JSON.stringify(schemaGraph).replace(/<\//g, '<\\/');
  const noscriptHtml = generateCrawlerNoscriptHtml(siteData, activePage, baseUrl, focusedBookId);

  let out = html;

  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeAttr(meta.title)}</title>`);

  out = out.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${escapeAttr(meta.description)}" />`
  );
  out = out.replace(
    /<meta\s+name="keywords"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="keywords" content="${escapeAttr(meta.keywords)}" />`
  );
  out = out.replace(
    /<meta\s+name="author"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="author" content="${escapeAttr(meta.author)}" />`
  );

  if (isNotFound) {
    out = out.replace(
      /<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="robots" content="noindex, nofollow" />`
    );
  }

  if (/<link\s+rel="canonical"/i.test(out)) {
    out = out.replace(
      /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
      `<link rel="canonical" href="${escapeAttr(meta.canonicalUrl)}" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `    <link rel="canonical" href="${escapeAttr(meta.canonicalUrl)}" />\n  </head>`
    );
  }

  if (/<link\s+rel="sitemap"/i.test(out)) {
    out = out.replace(
      /<link\s+rel="sitemap"[^>]*\/?>/i,
      `<link rel="sitemap" type="application/xml" title="Sitemap" href="${escapeAttr(baseUrl)}/sitemap.xml" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `    <link rel="sitemap" type="application/xml" title="Sitemap" href="${escapeAttr(baseUrl)}/sitemap.xml" />\n  </head>`
    );
  }

  if (/<link\s+rel="alternate"\s+type="text\/plain"/i.test(out)) {
    out = out.replace(
      /<link\s+rel="alternate"\s+type="text\/plain"[^>]*\/?>/i,
      `<link rel="alternate" type="text/plain" title="LLMs Knowledge Profile" href="${escapeAttr(baseUrl)}/llms.txt" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `    <link rel="alternate" type="text/plain" title="LLMs Knowledge Profile" href="${escapeAttr(baseUrl)}/llms.txt" />\n  </head>`
    );
  }

  out = out.replace(
    /<meta\s+property="og:site_name"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:site_name" content="${escapeAttr(`${siteData.author.name} Official Website`)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:type" content="${escapeAttr(meta.ogType)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:title" content="${escapeAttr(meta.title)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:description" content="${escapeAttr(meta.description)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:image" content="${escapeAttr(authorImage)}" />`
  );
  if (/<meta\s+property="og:image:alt"/i.test(out)) {
    out = out.replace(
      /<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:image:alt" content="${escapeAttr(imageAlt)}" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `    <meta property="og:image:alt" content="${escapeAttr(imageAlt)}" />\n  </head>`
    );
  }

  if (/<meta\s+property="og:url"/i.test(out)) {
    out = out.replace(
      /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${escapeAttr(meta.canonicalUrl)}" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `  <meta property="og:url" content="${escapeAttr(meta.canonicalUrl)}" />\n  </head>`
    );
  }

  out = out.replace(/<meta\s+name="twitter:site"\s+content="[^"]*"\s*\/?>\s*/i, '');
  out = out.replace(/<meta\s+name="twitter:creator"\s+content="[^"]*"\s*\/?>\s*/i, '');

  out = out.replace(
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:title" content="${escapeAttr(meta.title)}" />`
  );
  out = out.replace(
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:description" content="${escapeAttr(meta.description)}" />`
  );
  out = out.replace(
    /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:image" content="${escapeAttr(authorImage)}" />`
  );
  if (/<meta\s+name="twitter:image:alt"/i.test(out)) {
    out = out.replace(
      /<meta\s+name="twitter:image:alt"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:image:alt" content="${escapeAttr(imageAlt)}" />`
    );
  } else {
    out = out.replace(
      /<\/head>/i,
      `    <meta name="twitter:image:alt" content="${escapeAttr(imageAlt)}" />\n  </head>`
    );
  }

  const safeEmbeddedSiteData = JSON.stringify(siteData).replace(/</g, '\\u003c');
  out = out.replace(
    /<script\s+type="application\/ld\+json"\s+id="schema-ld-json">[\s\S]*?<\/script>/i,
    `<script type="application/ld+json" id="schema-ld-json">\n${schemaJson}\n    </script>\n    <script id="studio-site-data">window.__SITE_DATA__=${safeEmbeddedSiteData};</script>`
  );

  out = out.replace(
    /<div\s+id=["']root["']\s*>\s*<\/div>/i,
    `<div id="root"></div>\n    ${noscriptHtml}`
  );

  return out;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '8mb' }));
  app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));
  app.use('/src/assets', express.static(path.join(__dirname, 'src', 'assets'), { maxAge: '7d' }));
  if (fs.existsSync(path.join(__dirname, 'public'))) {
    app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '7d' }));
  }

  app.get('/favicon.ico', (_req, res) => {
    const publicIco = path.join(__dirname, 'public', 'favicon.ico');
    if (fs.existsSync(publicIco)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
      res.sendFile(publicIco);
      return;
    }
    res.status(204).end();
  });

  let activeSiteData = loadServerSiteData();

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', author: activeSiteData.author.name });
  });

  app.get('/api/site-data', (req, res) => {
    sendCompressed(
      req,
      res,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(activeSiteData),
      'no-cache'
    );
  });

  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.join(__dirname, 'dist', 'index.html'));

  app.post('/api/upload-image', (req, res) => {
    const allowed = isStudioWriteRequestAllowed({
      host: req.get('x-forwarded-host') || req.get('host'),
      origin: req.get('origin'),
      referer: req.get('referer'),
      isProd,
    });
    if (!allowed) {
      res.status(403).json({ error: 'Image upload is only enabled inside AI Studio workspace.' });
      return;
    }

    const body = req.body as { dataUrl?: string } | null;
    const parsed = parseRasterImageDataUrl(body?.dataUrl || '');
    if (!parsed) {
      res.status(400).json({ error: 'Invalid or unsupported raster image file (max 5 MB PNG/JPG/WEBP/GIF).' });
      return;
    }

    try {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      const filename = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${parsed.ext}`;
      fs.writeFileSync(path.join(UPLOADS_DIR, filename), parsed.buffer);
      res.json({ ok: true, url: `/uploads/${filename}` });
    } catch {
      res.status(500).json({ error: 'Failed to store uploaded image.' });
    }
  });

  app.post('/api/site-data', (req, res) => {
    const allowed = isStudioWriteRequestAllowed({
      host: req.get('x-forwarded-host') || req.get('host'),
      origin: req.get('origin'),
      referer: req.get('referer'),
      isProd,
    });
    if (!allowed) {
      res.status(403).json({ error: 'Site editing is only enabled inside AI Studio workspace.' });
      return;
    }

    const incoming = req.body as Partial<SiteData> | null;
    if (!incoming || !incoming.author || typeof incoming.author.name !== 'string' || !Array.isArray(incoming.books)) {
      res.status(400).json({ error: 'Invalid site data payload' });
      return;
    }
    activeSiteData = normalizeServerSiteData({
      ...incoming,
      updatedAt: typeof incoming.updatedAt === 'number' ? incoming.updatedAt : Date.now(),
    });
    saveServerSiteData(activeSiteData);
    res.json({ ok: true, updatedAt: activeSiteData.updatedAt });
  });

  app.post('/api/reviews', (req, res) => {
    const body = req.body as {
      bookId?: string;
      bookTitle?: string;
      authorName?: string;
      rating?: number;
      reviewTitle?: string;
      content?: string;
    } | null;

    if (!body || !body.bookId || !body.content || typeof body.rating !== 'number') {
      res.status(400).json({ error: 'Invalid review payload' });
      return;
    }

    const newReview = {
      id: 'rev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      bookId: String(body.bookId),
      bookTitle: String(body.bookTitle || ''),
      authorName: String(body.authorName || 'Anonymous Reader').trim() || 'Anonymous Reader',
      rating: Math.min(5, Math.max(1, Math.round(body.rating))),
      reviewTitle: body.reviewTitle ? String(body.reviewTitle).trim() : undefined,
      content: String(body.content).trim(),
      date: new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
      verifiedReader: true,
    };

    activeSiteData = {
      ...activeSiteData,
      reviews: [newReview, ...(activeSiteData.reviews || [])],
      updatedAt: Date.now(),
    };
    saveServerSiteData(activeSiteData);
    res.json({ ok: true, review: newReview, updatedAt: activeSiteData.updatedAt });
  });

  app.get('/robots.txt', (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    sendCompressed(req, res, 200, 'text/plain; charset=utf-8', generateRobotsTxt(baseUrl), 'public, max-age=3600');
  });

  app.get('/sitemap.xml', (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    sendCompressed(
      req,
      res,
      200,
      'application/xml; charset=utf-8',
      generateSitemapXml(activeSiteData, baseUrl),
      'public, max-age=3600'
    );
  });

  app.get('/llms.txt', (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    sendCompressed(
      req,
      res,
      200,
      'text/plain; charset=utf-8',
      generateLlmsTxt(activeSiteData, baseUrl),
      'public, max-age=3600'
    );
  });

  let viteServer: Awaited<ReturnType<typeof import('vite')['createServer']>> | null = null;

  if (isProd) {
    app.use(
      express.static(path.join(__dirname, 'dist'), {
        index: false,
        maxAge: '1y',
        immutable: true,
      })
    );
  } else {
    // Serve a clean WebSocket-free @vite/client implementation so style injection
    // works without attempting external HMR WebSocket connections when HMR is disabled.
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.send(`
export class ErrorOverlay extends HTMLElement {}
const noop = () => {};
export function createHotContext() {
  return {
    data: {},
    accept: noop,
    acceptExports: noop,
    dispose: noop,
    prune: noop,
    invalidate: noop,
    on: noop,
    off: noop,
    send: noop,
  };
}
export function injectQuery(id) {
  return id;
}
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    viteServer = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'custom',
    });
    app.use(viteServer.middlewares);
  }

  app.get('*', async (req, res, next) => {
    try {
      const reqPath = req.path || '/';
      if (reqPath.startsWith('/api/')) {
        next();
        return;
      }

      // Skip missing asset extensions instead of returning HTML
      if (/\.(js|css|map|png|jpg|jpeg|webp|gif|svg|ico|woff|woff2|ttf|json)$/i.test(reqPath)) {
        res.status(404).end();
        return;
      }

      // Normalize non-root trailing slashes via permanent 301 redirect
      if (reqPath.length > 1 && reqPath.endsWith('/')) {
        const qs = req.originalUrl.includes('?')
          ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
          : '';
        res.redirect(301, `${reqPath.replace(/\/+$/, '')}${qs}`);
        return;
      }

      // Permanent 301 redirects for retired/legacy routes so search engines consolidate cleanly
      const cleanReqPath = reqPath.replace(/^\/+|\/+$/g, '').toLowerCase();
      if (
        ['contact', 'privacy', 'terms', 'faq', 'education', 'parents', 'principles'].includes(
          cleanReqPath
        )
      ) {
        res.redirect(301, '/about');
        return;
      }
      if (cleanReqPath === 'campaigns') {
        res.redirect(301, '/');
        return;
      }
      if (['novellas', 'reviews', 'testimonials', 'extras'].includes(cleanReqPath)) {
        res.redirect(301, '/books');
        return;
      }
      if (['photos', 'activities'].includes(cleanReqPath)) {
        res.redirect(301, '/gallery');
        return;
      }
      if (cleanReqPath === 'news') {
        res.redirect(301, '/blogs');
        return;
      }

      const templatePath = isProd
        ? path.join(__dirname, 'dist', 'index.html')
        : path.join(__dirname, 'index.html');
      let template = fs.readFileSync(templatePath, 'utf-8');

      if (!isProd && viteServer) {
        template = await viteServer.transformIndexHtml(req.originalUrl, template);
      }

      const baseUrl = resolveBaseUrl(req);
      const activePage = parsePathnamePage(reqPath);
      const focusedBook = parseBookSlugFromPath(reqPath, activeSiteData.books);
      const isKnownRoute =
        cleanReqPath === '' ||
        cleanReqPath === 'about' ||
        cleanReqPath === 'books' ||
        cleanReqPath === 'gallery' ||
        cleanReqPath === 'blogs' ||
        Boolean(focusedBook);

      const renderedHtml = injectRouteSeoIntoHtml(
        template,
        activeSiteData,
        activePage,
        baseUrl,
        focusedBook?.id,
        !isKnownRoute
      );

      sendCompressed(
        req,
        res,
        isKnownRoute ? 200 : 404,
        'text/html; charset=utf-8',
        renderedHtml,
        isProd ? 'public, max-age=300, must-revalidate' : 'no-cache'
      );
    } catch (err) {
      if (viteServer && err instanceof Error) {
        viteServer.ssrFixStacktrace(err);
      }
      next(err);
    }
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
