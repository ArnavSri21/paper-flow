import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import webpush from 'web-push';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT =
  Number(process.env.DEFAULT_APP_PORT) ||
  (process.env.NGINX_PORT ? 3000 : Number(process.env.PORT)) ||
  3000;

// Shared non-blocking debounced JSON writer (compact JSON, coalesces rapid writes)
const _pendingJsonWrites = new Map();
function scheduleJsonWrite(filePath, getPayload, delayMs = 250) {
  const existing = _pendingJsonWrites.get(filePath);
  if (existing && existing.timer) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    _pendingJsonWrites.delete(filePath);
    try {
      const jsonStr = JSON.stringify(getPayload());
      fs.promises.writeFile(filePath, jsonStr, 'utf8').catch((err) => {
        console.warn('[Persist] Async write failed for', path.basename(filePath), err.message);
      });
    } catch (err) {
      console.warn('[Persist] Serialize failed for', path.basename(filePath), err.message);
    }
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  _pendingJsonWrites.set(filePath, { timer, getPayload });
}
function flushPendingJsonWritesSync() {
  for (const [filePath, entry] of _pendingJsonWrites.entries()) {
    if (entry.timer) clearTimeout(entry.timer);
    try {
      fs.writeFileSync(filePath, JSON.stringify(entry.getPayload()), 'utf8');
    } catch (e) {}
  }
  _pendingJsonWrites.clear();
}
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.once(sig, () => {
    flushPendingJsonWritesSync();
    process.exit(0);
  });
});

// Lightweight built-in gzip compression for JSON/HTML/JS/CSS responses >= 1KB
app.use((req, res, next) => {
  const ae = String(req.headers['accept-encoding'] || '');
  if (!ae.includes('gzip') || req.method === 'HEAD') return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const str = JSON.stringify(body);
    if (str.length < 1024 || res.headersSent) {
      return origJson(body);
    }
    zlib.gzip(Buffer.from(str, 'utf8'), { level: 5 }, (err, gz) => {
      if (err || res.headersSent) {
        return origJson(body);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(gz.length));
      res.end(gz);
    });
    return res;
  };
  next();
});

app.use(express.json());

// Enable CORS for API endpoints so the Android APK WebView and web client can access them
app.use('/api', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Developer-User');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getBaseUrl(req) {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

// ── AI-SUMMARIZED MULTI-SECTOR NEWS ENGINE (ON-DEMAND ON WEBSITE OPEN) ──
const NEWS_REFRESH_INTERVAL_MS = 3 * 60 * 1000; // Fresh sync on user open (3-min shared cache window)
const NEWS_MAX_AGE_MS = 10 * 24 * 60 * 60 * 1000; // Keep only latest 10 days of news
const CORE_NEWS_CATEGORIES = [
  'hollywood',
  'bollywood',
  'marvel',
  'facts',
  'science',
  'games',
  'ai',
  'tech',
  'hotties',
];
const EQUAL_NEWS_QUOTA_PER_CATEGORY = 7; // Equal representation across every sector (7 x 9 = 63 balanced items)
let aiTechNewsState = {
  items: [],
  lastUpdated: 0,
  isRefreshing: false,
  groundingSources: [],
};

function isWithinTenDaysWindow(tsMs) {
  const numeric = Number(tsMs || 0);
  if (!numeric || Number.isNaN(numeric)) return false;
  return numeric >= Date.now() - NEWS_MAX_AGE_MS;
}

function makeDeterministicNewsId(title, url) {
  const raw = `${String(url || '').trim().toLowerCase()}|${String(title || '').trim().toLowerCase()}`;
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 14);
  return `__ainews__${hash}`;
}

function extractDomainName(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '');
    const parts = host.split('.');
    if (parts.length >= 2) {
      const main = parts[parts.length - 2];
      const map = {
        techcrunch: 'TechCrunch',
        theverge: 'The Verge',
        arstechnica: 'Ars Technica',
        wired: 'Wired',
        technologyreview: 'MIT Technology Review',
        venturebeat: 'VentureBeat',
        openai: 'OpenAI',
        anthropic: 'Anthropic',
        google: 'Google AI',
        deepmind: 'Google DeepMind',
        microsoft: 'Microsoft',
        nvidia: 'NVIDIA',
        github: 'GitHub',
        huggingface: 'Hugging Face',
        ieee: 'IEEE Spectrum',
        reuters: 'Reuters Tech',
        bloomberg: 'Bloomberg Tech',
        bbc: 'BBC Tech',
        nytimes: 'NYT Tech',
        engadget: 'Engadget',
        zdnet: 'ZDNET',
        tomshardware: "Tom's Hardware",
      };
      if (map[main.toLowerCase()]) return map[main.toLowerCase()];
      return main.charAt(0).toUpperCase() + main.slice(1);
    }
    return host;
  } catch (e) {
    return 'Tech Source';
  }
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlTags(html) {
  if (!html) return '';
  return decodeHtmlEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
  );
}

function isReliableNewsImageUrl(url) {
  const clean = String(url || '').trim();
  if (!clean.startsWith('https://')) return false;
  if (
    /favicon|logo|icon|avatar|1x1|pixel|spacer|blank\.gif|placeholder|tracker|badge|button|banner-ad|sprite|spinner|loading|default-share|gravatar|\.svg(?:$|\?)/i.test(
      clean
    )
  ) {
    return false;
  }
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes('.')) return false;
    return true;
  } catch (e) {
    return false;
  }
}

const verifiedTopicImageCache = new Map();

function extractSearchQueryFromHeadline(title = '', categoryKey = '') {
  const clean = String(title || '')
    .replace(/^(?:Mind-Blowing Fact|Bizarre Fact|Red Carpet Hotties|Bollywood & Global Glamour Icons)\s*:\s*/i, '')
    .replace(/['"“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Check for well-known primary subjects first for pinpoint Wikipedia/Wikimedia image accuracy
  const priorityEntities = [
    ['christopher nolan', 'Christopher Nolan'],
    ['dune messiah', 'Timothée Chalamet'],
    ['denis villeneuve', 'Denis Villeneuve'],
    ['shah rukh khan', 'Shah Rukh Khan'],
    ['ramayana', 'Ranbir Kapoor'],
    ['ranbir kapoor', 'Ranbir Kapoor'],
    ['avengers: doomsday', 'Robert Downey Jr.'],
    ['doctor doom', 'Robert Downey Jr.'],
    ['spider-man', 'Tom Holland'],
    ['tom holland', 'Tom Holland'],
    ['sharks are older', 'Great white shark'],
    ['neutron star', 'Neutron star'],
    ['james webb space telescope', 'James Webb Space Telescope'],
    ['jwst', 'James Webb Space Telescope'],
    ['grand theft auto', 'Grand Theft Auto'],
    ['nintendo switch', 'Nintendo Switch'],
    ['sydney sweeney', 'Sydney Sweeney'],
    ['ana de armas', 'Ana de Armas'],
    ['zendaya', 'Zendaya'],
    ['deepika padukone', 'Deepika Padukone'],
    ['disha patani', 'Disha Patani'],
    ['kiara advani', 'Kiara Advani'],
  ];
  const lower = clean.toLowerCase();
  for (const [needle, query] of priorityEntities) {
    if (lower.includes(needle)) return query;
  }

  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'into', 'over', 'after', 'before', 'under', 'about',
    'amid', 'how', 'why', 'what', 'when', 'where', 'who', 'new', 'next', 'first', 'latest',
    'update', 'news', 'report', 'reveals', 'unveils', 'shares', 'locks', 'completes', 'tested',
    'breakdown', 'showdown', 'fact', 'facts', 'bizarre', 'mind-blowing', 'global', 'massive'
  ]);
  const words = clean
    .split(/[^A-Za-z0-9-]+/)
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
  return words.slice(0, 4).join(' ') || clean.slice(0, 45);
}

async function verifyAndFindClosestStoryImage(title, existingImage = '', categoryKey = '', usedImages = new Set()) {
  const cleanExisting = String(existingImage || '').trim();
  if (
    isReliableNewsImageUrl(cleanExisting) &&
    !cleanExisting.includes('images.unsplash.com') &&
    !usedImages.has(cleanExisting)
  ) {
    return { imageUrl: cleanExisting, verifiedFactSnippet: '' };
  }

  const searchQuery = extractSearchQueryFromHeadline(title, categoryKey);
  if (!searchQuery) {
    return { imageUrl: cleanExisting, verifiedFactSnippet: '' };
  }

  const cacheKey = `${categoryKey}:${searchQuery.toLowerCase()}`;
  if (verifiedTopicImageCache.has(cacheKey)) {
    const cached = verifiedTopicImageCache.get(cacheKey);
    if (cached?.imageUrl && !usedImages.has(cached.imageUrl)) {
      return cached;
    }
  }

  let foundImageUrl = '';
  let verifiedFactSnippet = '';

  // Search 1: Wikipedia MediaWiki pageimages + intro extract verification
  const wikiSearchPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2600);
      const apiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
        searchQuery
      )}&gsrlimit=4&prop=pageimages|extracts&exintro=1&explaintext=1&exchars=260&piprop=original|thumbnail&pithumbsize=1200&format=json&origin=*`;
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': 'PaperFlowNewsVerifier/1.0 (https://paperflow.app)' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
      pages.sort((a, b) => (a.index || 99) - (b.index || 99));
      for (const p of pages) {
        const candidate = p?.thumbnail?.source || p?.original?.source || '';
        if (
          isReliableNewsImageUrl(candidate) &&
          !/\.(?:svg|gif|tif|tiff|pdf)(?:$|\?)/i.test(candidate) &&
          !usedImages.has(candidate)
        ) {
          return {
            imageUrl: candidate,
            extract: String(p?.extract || '').trim(),
          };
        }
      }
    } catch (e) {}
    return null;
  })();

  // Search 2: Wikimedia Commons direct photograph search
  const commonsSearchPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2600);
      const commonsUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
        `${searchQuery} filetype:bitmap`
      )}&gsrnamespace=6&gsrlimit=4&prop=imageinfo&iiprop=url&iiurlwidth=1200&format=json&origin=*`;
      const res = await fetch(commonsUrl, {
        headers: { 'User-Agent': 'PaperFlowNewsVerifier/1.0 (https://paperflow.app)' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
      for (const p of pages) {
        const info = Array.isArray(p?.imageinfo) ? p.imageinfo[0] : null;
        const candidate = info?.thumburl || info?.url || '';
        if (
          isReliableNewsImageUrl(candidate) &&
          !/\.(?:svg|gif|tif|tiff|pdf)(?:$|\?)/i.test(candidate) &&
          !usedImages.has(candidate)
        ) {
          return candidate;
        }
      }
    } catch (e) {}
    return null;
  })();

  const [wikiRes, commonsImg] = await Promise.all([wikiSearchPromise, commonsSearchPromise]);
  if (wikiRes?.imageUrl) {
    foundImageUrl = wikiRes.imageUrl;
    verifiedFactSnippet = wikiRes.extract || '';
  } else if (commonsImg) {
    foundImageUrl = commonsImg;
  }

  const result = {
    imageUrl: foundImageUrl || cleanExisting,
    verifiedFactSnippet,
  };
  if (foundImageUrl) {
    verifiedTopicImageCache.set(cacheKey, result);
  }
  return result;
}

async function fetchArticleExcerptAndDiscussion(seed) {
  let metaDesc = '';
  const bodyParagraphs = [];
  const discussionInsights = [];

  // 1. Fetch source article HTML for og:description, og:image, twitter:image, JSON-LD image & lead paragraphs
  if (seed.url && !/\.(pdf|zip|mp4|mov|png|jpg)$/i.test(seed.url)) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3200);
      const res = await fetch(seed.url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) {
          const html = (await res.text()).slice(0, 180000);
          const ogMatch =
            html.match(
              /<meta[^>]+(?:property|name)=["'](?:og:description|twitter:description|description)["'][^>]+content=["']([^"']{35,600})["']/i
            ) ||
            html.match(
              /<meta[^>]+content=["']([^"']{35,600})["'][^>]+(?:property|name)=["'](?:og:description|twitter:description|description)["']/i
            );
          if (ogMatch && ogMatch[1]) {
            metaDesc = decodeHtmlEntities(ogMatch[1]);
          }

          const ogImgMatch =
            html.match(
              /<meta[^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image|twitter:image:src)["'][^>]+content=["'](https?:\/\/[^"']+)["']/i
            ) ||
            html.match(
              /<meta[^>]+content=["'](https?:\/\/[^"']+)["'][^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image|twitter:image:src)["']/i
            ) ||
            html.match(/"image"\s*:\s*(?:\{\s*"@type"\s*:\s*"ImageObject"[^}]*"url"\s*:\s*)?"(https:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
          if (ogImgMatch && ogImgMatch[1]) {
            const candidateImg = decodeHtmlEntities(ogImgMatch[1]).trim();
            if (isReliableNewsImageUrl(candidateImg)) {
              seed.extractedImage = candidateImg;
            }
          }

          const pRegex = /<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/gi;
          let match;
          while ((match = pRegex.exec(html)) !== null && bodyParagraphs.length < 5) {
            const cleaned = stripHtmlTags(match[1]).replace(/\s+/g, ' ').trim();
            if (
              cleaned.length >= 85 &&
              cleaned.length <= 720 &&
              !/cookie|privacy policy|terms of service|subscribe to our|sign up for|all rights reserved|enable javascript|advertisement/i.test(
                cleaned
              )
            ) {
              if (!bodyParagraphs.includes(cleaned) && cleaned !== metaDesc) {
                bodyParagraphs.push(cleaned);
              }
            }
          }
        }
      }
    } catch (e) {
      // Ignore individual article fetch timeout
    }
  }

  // 2. Multi-search verification & closest image lookup via Wikipedia / Wikimedia Commons if article has no direct publisher photo
  if (!seed.extractedImage || seed.extractedImage.includes('images.unsplash.com')) {
    try {
      const verified = await verifyAndFindClosestStoryImage(
        seed.title,
        seed.extractedImage || '',
        seed.categoryKey || ''
      );
      if (verified.imageUrl && isReliableNewsImageUrl(verified.imageUrl)) {
        seed.extractedImage = verified.imageUrl;
      }
      if (verified.verifiedFactSnippet && bodyParagraphs.length < 3) {
        bodyParagraphs.push(verified.verifiedFactSnippet);
      }
    } catch (e) {}
  }

  // 3. Also pull top technical commentary from HN Algolia item API if objectID is available
  if (seed.objectID) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2400);
      const hnRes = await fetch(`https://hn.algolia.com/api/v1/items/${seed.objectID}`, {
        headers: { 'User-Agent': 'PaperFlow-NewsBot/1.0' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (hnRes.ok) {
        const hnData = await hnRes.json();
        if (hnData && Array.isArray(hnData.children)) {
          for (const child of hnData.children) {
            if (!child || !child.text) continue;
            const cleaned = stripHtmlTags(child.text).replace(/\s+/g, ' ').trim();
            if (cleaned.length >= 65 && discussionInsights.length < 3) {
              discussionInsights.push(cleaned.slice(0, 440));
            }
          }
        }
      }
    } catch (e) {}
  }

  return {
    metaDesc,
    bodyParagraphs,
    discussionInsights,
    extractedImage: isReliableNewsImageUrl(seed.extractedImage) ? seed.extractedImage : '',
  };
}

function cleanRoboticPrefixes(text) {
  if (!text) return '';
  return String(text)
    .replace(/^(?:📌|🔥|⚡|🔍|💡)\s*/gm, '')
    .replace(/^(?:Executive Briefing|Key Overview|Overview|Summary|TL;DR|The Unfiltered Debate)\s*:\s*/gim, '')
    .replace(/^(?:Key Report Details|Technical & Industry Breakdown|Technical & Industry Details|Key Details)\s*:\s*/gim, '')
    .replace(/^(?:Technical Context & Analysis|Why It Matters|Industry Impact|Takeaway|Why It's Shaking Up [^:]+)\s*:\s*/gim, '')
    .trim();
}

// ZERO MODERATION ON NEWS: Allow all authentic breaking, controversial, spicy, or debated stories through
function isInterestingTechStory(title, url = '') {
  const t = String(title || '').trim();
  const u = String(url || '').trim();
  if (!t || t.length < 10 || !u.startsWith('http')) return false;
  return true;
}

// Large, diverse, non-overlapping per-category image pools so fallback banners never repeat across cards
const CURATED_CATEGORY_BANNERS = {
  hollywood: [
    'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1478720568477-152d9b164e26?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1440404653325-ab127d49abc1?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1594909122845-11baa439b7bf?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1574267432553-4b4628081c31?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1485846234645-a62644f84728?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1524985069026-dd778a71c7b4?auto=format&fit=crop&w=1200&q=80',
  ],
  bollywood: [
    'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1570168007204-dfb528c6958f?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1567157577867-05ccb1388e66?auto=format&fit=crop&w=1200&q=80',
  ],
  cinema: [
    'https://images.unsplash.com/photo-1518676590629-3dcbd9c5a5c9?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1460881680858-30d872d5b530?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1505686994434-e3cc5abf1330?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1598899134739-24c46f58b8c0?auto=format&fit=crop&w=1200&q=80',
  ],
  marvel: [
    'https://images.unsplash.com/photo-1635805737707-575885ab0820?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1608889175123-8ee362201f81?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1612036782180-6f0b6cd846fe?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1569003339405-ea396a5a8a90?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1531259683007-016a7b628fc3?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1588497859490-85d1c17db96d?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1559535332-db9971090158?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?auto=format&fit=crop&w=1200&q=80',
  ],
  facts: [
    'https://images.unsplash.com/photo-1560275619-4662e36fa65c?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1457369804613-52c61a468e7d?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1461360370896-922624d12aa1?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1509228468518-180dd4864904?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?auto=format&fit=crop&w=1200&q=80',
  ],
  science: [
    'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1532094349884-543bc11b234d?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1507413245164-6160d8298b31?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1518152006812-edab29b069ac?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1614730321146-b6fa6a46bcb4?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1579154204601-01588f351e67?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1581093458791-9f3c3900df4b?auto=format&fit=crop&w=1200&q=80',
  ],
  games: [
    'https://images.unsplash.com/photo-1511512578047-dfb367046420?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1550745165-9bc0b252726f?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1538481199705-c710c4e965fc?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1612287230202-1ff1d85d1bdf?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1552820728-8b83bb6b773f?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1593305841991-05c297ba4575?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1605901309584-818e25960a8f?auto=format&fit=crop&w=1200&q=80',
  ],
  hotties: [
    'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1469334031218-e382a71b716b?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1509631179647-0177331693ae?auto=format&fit=crop&w=1200&q=80',
  ],
  ai: [
    'https://images.unsplash.com/photo-1677442136019-21780ecad995?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1655720828018-edd2daec9349?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1485827404703-89b55fcc595e?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1531746790731-6c087fecd65a?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1634017839464-5c339ebe3cb4?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1639762681485-074b7f938ba0?auto=format&fit=crop&w=1200&q=80',
  ],
  tech: [
    'https://images.unsplash.com/photo-1518770660439-4636190af475?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1591799264318-7e6ef8ddb7ea?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1555664424-778a1e5e1b48?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1563770660941-20978e870e26?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1558494949-ef010cbdcc31?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1563986768609-322da13575f3?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1544197150-b99a580bb7a8?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1517694712202-14dd9538aa97?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1461749280684-dccba630e2f6?auto=format&fit=crop&w=1200&q=80',
  ],
};

// Rigid single-category classification based strictly on feed source, URL domain, and headline (never body filler text)
function detectRigidCategoryKey(title = '', sourceName = '', defaultCategoryKey = '', url = '') {
  const headline = String(title || '').trim();
  const src = `${sourceName || ''} ${url || ''}`.toLowerCase();
  const cleanDefault = String(defaultCategoryKey || '').trim().toLowerCase();

  // 1. Explicit Marvel/MCU headline or source always takes 'marvel'
  if (
    /\b(marvel|mcu|avengers|spider-man|spiderman|x-men|wolverine|deadpool|doctor doom|fantastic four|daredevil|kevin feige|iron man|captain america|thor|black panther|guardians of the galaxy|secret wars|doomsday|shang-chi|blade|mutants)\b/i.test(
      headline
    ) ||
    /collider\.com\/tag\/marvel|marvel/i.test(src)
  ) {
    return 'marvel';
  }

  // 2. If the story comes from a dedicated sector feed with an explicit defaultCategoryKey, honor it strictly
  const validSectorKeys = new Set([
    'hollywood',
    'bollywood',
    'cinema',
    'marvel',
    'facts',
    'science',
    'games',
    'hotties',
    'ai',
    'tech',
  ]);
  if (validSectorKeys.has(cleanDefault) && cleanDefault !== 'tech') {
    return cleanDefault;
  }

  // 3. Domain / Publisher strict routing
  if (/bollywoodhungama|indianexpress\.com\/section\/entertainment\/bollywood|filmfare|pinkvilla/i.test(src)) {
    return 'bollywood';
  }
  if (/variety\.com|hollywoodreporter\.com|deadline\.com|indiewire\.com/i.test(src)) {
    return 'hollywood';
  }
  if (/polygon\.com|gamespot\.com|ign\.com|kotaku\.com|eurogamer\.net|pcgamer\.com/i.test(src)) {
    return 'games';
  }
  if (/smithsonianmag\.com|atlasobscura\.com|mentalfloss\.com/i.test(src)) {
    return 'facts';
  }
  if (/sciencedaily\.com|nasa\.gov|space\.com|nature\.com|newscientist\.com|phys\.org/i.test(src)) {
    return 'science';
  }
  if (/pagesix\.com|vogue\.com|gq\.com|elle\.com|harpersbazaar\.com|cosmopolitan\.com/i.test(src)) {
    return 'hotties';
  }

  // 4. Headline-only strict classification for general feeds (HN, The Verge, Ars, TechCrunch)
  if (
    /\b(bollywood|shah rukh|srk|salman khan|aamir khan|ranbir kapoor|deepika padukone|alia bhatt|priyanka chopra|hrithik roshan|karan johar|yrf|ramayana|sai pallavi|sujoy ghosh|pathaan|jawan|tollywood)\b/i.test(
      headline
    )
  ) {
    return 'bollywood';
  }
  if (
    /\b(hotties|red carpet|glamour icon|bombshell|supermodel|vogue|met gala|fashion week|sydney sweeney|ana de armas|disha patani|kiara advani|couture gown|photoshoot)\b/i.test(
      headline
    )
  ) {
    return 'hotties';
  }
  if (
    /\b(hollywood|oscars|academy award|box office|christopher nolan|denis villeneuve|dune messiah|scorsese|tarantino|warner bros|universal pictures|paramount|a24|imax|cannes|timothée chalamet|zendaya)\b/i.test(
      headline
    )
  ) {
    return 'hollywood';
  }
  if (
    /\b(gta|grand theft auto|playstation|ps5|ps6|xbox|nintendo switch|steam deck|elden ring|zelda|call of duty|fortnite|valorant|esports|rockstar games|unreal engine|game engine|gaming)\b/i.test(
      headline
    )
  ) {
    return 'games';
  }
  if (
    /\b(mind-blowing fact|bizarre fact|did you know|weird history|sharks are older|teaspoon of neutron star|guinness record|ancient mystery)\b/i.test(
      headline
    )
  ) {
    return 'facts';
  }
  if (
    /\b(nasa|james webb|jwst|exoplanet|astrophysics|black hole|supernova|quantum physics|nuclear fusion|crispr|paleontology|archaeology|cern|particle accelerator|space telescope)\b/i.test(
      headline
    )
  ) {
    return 'science';
  }
  if (
    /\b(ai|llm|gpt|chatgpt|claude|gemini|openai|anthropic|deepseek|llama|mistral|qwen|neural net|machine learning|deepmind|copilot|agentic|diffusion model|transformer|fine-tuning|reasoning model)\b/i.test(
      headline
    )
  ) {
    return 'ai';
  }

  return 'tech';
}

function getRigidTopicTagsForCategoryKey(categoryKey = 'tech', title = '') {
  switch (categoryKey) {
    case 'marvel':
      return ['Marvel & MCU'];
    case 'hollywood':
      return ['Hollywood Cinema', 'Cinema & Film'];
    case 'bollywood':
      return ['Bollywood Cinema', 'Cinema & Film'];
    case 'cinema':
      return ['Cinema & Film'];
    case 'facts':
      return ['Mind-Blowing Facts'];
    case 'science':
      return ['Science & Discovery'];
    case 'games':
      return ['Gaming & Esports'];
    case 'hotties':
      return ['Hotties & Glamour Icons'];
    case 'ai':
      if (/\b(agent|coding|copilot|cursor|mcp)\b/i.test(title)) {
        return ['AI Agents & Coding', 'LLMs & Foundation Models'];
      }
      if (/\b(robot|humanoid|waymo|autonomous)\b/i.test(title)) {
        return ['Robotics & Embodied AI', 'LLMs & Foundation Models'];
      }
      return ['LLMs & Foundation Models'];
    case 'tech':
    default:
      if (/\b(gpu|nvidia|amd|intel|tsmc|chip|semiconductor|silicon)\b/i.test(title)) {
        return ['GPUs, Chips & Hardware'];
      }
      if (/\b(linux|rust|kernel|postgres|cloud|kubernetes|security|zero-day|encryption)\b/i.test(title)) {
        return ['Systems, Cloud & Security'];
      }
      return ['Emerging Tech'];
  }
}

function detectStoryTopicTags(title, body = '', defaultTopic = '', categoryKey = '') {
  const resolvedKey =
    categoryKey ||
    detectRigidCategoryKey(title, '', defaultTopicToCategoryKey(defaultTopic), '');
  return getRigidTopicTagsForCategoryKey(resolvedKey, title);
}

function defaultTopicToCategoryKey(defaultTopic = '') {
  const t = String(defaultTopic || '').toLowerCase();
  if (t.includes('marvel')) return 'marvel';
  if (t.includes('bollywood')) return 'bollywood';
  if (t.includes('hollywood')) return 'hollywood';
  if (t.includes('cinema')) return 'cinema';
  if (t.includes('fact')) return 'facts';
  if (t.includes('science')) return 'science';
  if (t.includes('gaming') || t.includes('game')) return 'games';
  if (t.includes('hotties') || t.includes('glamour')) return 'hotties';
  if (t.includes('llm') || t.includes('ai')) return 'ai';
  return '';
}

function getCuratedNewsBannerImage(title = '', topicTags = [], extractedImage = '', categoryKey = '', usedImages = null) {
  const cleanExtracted = String(extractedImage || '').trim();
  if (
    isReliableNewsImageUrl(cleanExtracted) &&
    (!usedImages || !usedImages.has(cleanExtracted))
  ) {
    if (usedImages) usedImages.add(cleanExtracted);
    return cleanExtracted;
  }

  const resolvedKey =
    categoryKey ||
    defaultTopicToCategoryKey((Array.isArray(topicTags) && topicTags[0]) || '') ||
    detectRigidCategoryKey(title, '', '', '');
  const pool = CURATED_CATEGORY_BANNERS[resolvedKey] || CURATED_CATEGORY_BANNERS.tech;

  let hash = 0;
  const str = String(title || resolvedKey);
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }

  for (let offset = 0; offset < pool.length; offset++) {
    const candidate = pool[(hash + offset) % pool.length];
    if (!usedImages || !usedImages.has(candidate)) {
      if (usedImages) usedImages.add(candidate);
      return candidate;
    }
  }

  // If all pool items were used, append a unique crop parameter so no two cards ever look identical
  const baseUrl = pool[hash % pool.length];
  const uniqueVariant = `${baseUrl}&sig=${hash % 997}`;
  if (usedImages) usedImages.add(uniqueVariant);
  return uniqueVariant;
}

function computeStoryInterestScore(seed) {
  const pts = Number(seed.points || 0);
  const cmts = Number(seed.numComments || 0);
  const t = String(seed.title || '');
  let bonus = 0;
  if (
    /\b(breakthrough|leak|controversy|lawsuit|banned|outage|hacked|zero-day|fired|resigns|open-source|launch|introducing|announcing|released|benchmark|reasoning|agent|robotics|quantum|chip|architecture|deepmind|openai|anthropic|gemini|nvidia|deepseek|llama|apple|google|meta|tesla|marvel|avengers|hollywood|bollywood|box office|trailer|gta|playstation|xbox|nintendo|nasa|cosmos|glamour|vogue)\b/i.test(
      t
    )
  ) {
    bonus += 65;
  }
  if (seed.isDirectEditorialFeed) {
    bonus += 75;
  }
  const ageHours = Math.max(1, (Date.now() - (seed.publishedAt || Date.now())) / 3600000);
  const recencyBoost = Math.max(0, 72 - ageHours) * 2.2;
  return pts * 1.4 + cmts * 1.9 + bonus + recencyBoost;
}

function buildComprehensiveSummary(seed, details, aiGeneratedSummary = '') {
  if (aiGeneratedSummary && aiGeneratedSummary.length >= 240) {
    return cleanRoboticPrefixes(aiGeneratedSummary).slice(0, 2800);
  }

  const paragraphs = [];
  const cleanMeta = details?.metaDesc || seed?.rssSummary ? cleanRoboticPrefixes(details?.metaDesc || seed?.rssSummary) : '';
  const bodyParas = Array.isArray(details?.bodyParagraphs)
    ? details.bodyParagraphs.map(cleanRoboticPrefixes).filter(Boolean)
    : [];
  const insights = Array.isArray(details?.discussionInsights)
    ? details.discussionInsights.map(cleanRoboticPrefixes).filter(Boolean)
    : [];
  const topicTags =
    seed?.topicTags ||
    detectStoryTopicTags(seed.title, cleanMeta, seed?.defaultTopic || '', seed?.categoryKey || '');
  const topicLabel = topicTags[0] || 'Culture & Tech';

  if (cleanMeta && cleanMeta.length >= 50) {
    const leadSentence =
      cleanMeta.endsWith('.') || cleanMeta.endsWith('!') || cleanMeta.endsWith('?')
        ? cleanMeta
        : `${cleanMeta}.`;
    paragraphs.push(
      `${leadSentence} First covered by ${seed.sourceName}, this story has quickly become a major talking point across the ${topicLabel.toLowerCase()} community${
        seed.points ? `, drawing ${seed.points} upvotes and ${seed.numComments || 0} active comments from readers examining every detail` : ''
      }.`
    );
  } else if (bodyParas.length > 0) {
    paragraphs.push(bodyParas[0]);
  } else {
    paragraphs.push(
      `${seed.sourceName} has published an in-depth feature on "${seed.title}", spotlighting a major moment within ${topicLabel.toLowerCase()}${
        seed.points ? ` that has already sparked ${seed.numComments || 0} discussions and ${seed.points} points` : ''
      }. The report breaks down the full backstory and why audiences and insiders are paying close attention.`
    );
  }

  for (let i = 0; i < bodyParas.length && paragraphs.length < 3; i++) {
    const p = bodyParas[i];
    if (p && !paragraphs.some((existing) => existing.includes(p.slice(0, 45)))) {
      paragraphs.push(p);
    }
  }

  if (insights.length > 0) {
    paragraphs.push(
      `Across community discussions, readers and insiders are weighing in on the story. One observer noted, "${insights[0]}"${
        insights[1] ? ` Another added perspective: "${insights[1]}"` : ''
      }`
    );
  } else if (paragraphs.join('\n\n').length < 560) {
    paragraphs.push(
      `For fans and enthusiasts following ${topicTags.join(' and ').toLowerCase()}, the story goes well beyond the initial headline. It underscores how rapidly creative production, audience expectations, and cultural trends are evolving—giving you the complete breakdown right here on Paper Flow without needing to leave the page.`
    );
  }

  return paragraphs.join('\n\n').slice(0, 2800);
}

function normalizeSourceInputUrl(rawUrl) {
  let clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = 'https://' + clean.replace(/^\/+/, '');
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch (e) {
    return '';
  }
}

function resolveMaybeRelativeUrl(candidateUrl, baseUrl) {
  const raw = decodeHtmlEntities(String(candidateUrl || '')).trim();
  if (!raw) return '';
  try {
    const resolved = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.href;
    }
  } catch (e) {}
  return '';
}

function parseRssOrAtomItems(xmlText, sourceName, defaultTopic = '', defaultCategoryKey = '', options = {}) {
  if (!xmlText || typeof xmlText !== 'string') return [];
  const items = [];
  const maxAgeMs = Number(options.maxAgeMs) || NEWS_MAX_AGE_MS;
  const baseUrl = options.baseUrl || '';
  const cutoffTs = Date.now() - maxAgeMs;

  const itemBlocks =
    xmlText.match(/<item\b[\s\S]*?<\/item>/gi) ||
    xmlText.match(/<entry\b[\s\S]*?<\/entry>/gi) ||
    [];

  for (const block of itemBlocks.slice(0, 15)) {
    const titleRaw =
      (block.match(/<title[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/title>/i) ||
        block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
        [])[1] || '';
    let title = stripHtmlTags(decodeHtmlEntities(titleRaw)).replace(/\s+/g, ' ').trim();
    let effectiveSourceName = sourceName;
    if (/news\.google\.com/i.test(baseUrl || '') || /google news/i.test(sourceName || '')) {
      const sourceTagMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
      const explicitPublisher = sourceTagMatch ? stripHtmlTags(decodeHtmlEntities(sourceTagMatch[1])).trim() : '';
      const dashIdx = title.lastIndexOf(' - ');
      if (dashIdx > 18 && dashIdx < title.length - 2) {
        const trailingPub = title.slice(dashIdx + 3).trim();
        title = title.slice(0, dashIdx).trim();
        effectiveSourceName = explicitPublisher || trailingPub || sourceName;
      } else if (explicitPublisher) {
        effectiveSourceName = explicitPublisher;
      }
    }

    let urlRaw =
      (block.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
        block.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']alternate["']/i) ||
        block.match(/<link[^>]+href=["']([^"']+)["']/i) ||
        block.match(/<link[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/link>/i) ||
        block.match(/<link[^>]*>([\s\S]*?)<\/link>/i) ||
        block.match(/<guid[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/guid>/i) ||
        block.match(/<guid[^>]*>(https?:\/\/[^<\s]+)<\/guid>/i) ||
        [])[1] || '';
    const url = resolveMaybeRelativeUrl(urlRaw, baseUrl);
    if (!title || !url || !url.startsWith('http')) continue;

    const descRaw =
      (block.match(/<content:encoded[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content:encoded>/i) ||
        block.match(/<description[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/i) ||
        block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
        block.match(/<summary[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/summary>/i) ||
        block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) ||
        block.match(/<content[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content>/i) ||
        block.match(/<content[^>]*>([\s\S]*?)<\/content>/i) ||
        [])[1] || '';
    let rssSummary = stripHtmlTags(decodeHtmlEntities(descRaw)).replace(/\s+/g, ' ').trim().slice(0, 620);
    // Google News RSS descriptions often just repeat the headline + publisher; clean redundant summary
    if (rssSummary && rssSummary.toLowerCase().startsWith(title.toLowerCase().slice(0, 35)) && rssSummary.length < title.length + 60) {
      rssSummary = '';
    }

    const imgMatch =
      block.match(/<media:(?:content|thumbnail)[^>]+url=["']([^"']+)["']/i) ||
      block.match(/<enclosure[^>]+url=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/i) ||
      block.match(/<enclosure[^>]+type=["']image\/[^"']+["'][^>]+url=["']([^"']+)["']/i) ||
      descRaw.match(/<img[^>]+src=["']([^"']+)["']/i) ||
      block.match(/<img[^>]+src=["']([^"']+)["']/i);
    const candidateImage = imgMatch && imgMatch[1] ? resolveMaybeRelativeUrl(imgMatch[1], url) : '';
    const extractedImage = isReliableNewsImageUrl(candidateImage) ? candidateImage : '';

    const dateRaw =
      (block.match(/<(?:pubDate|published|updated|dc:date)[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/(?:pubDate|published|updated|dc:date)>/i) ||
        block.match(/<(?:pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated|dc:date)>/i) ||
        [])[1] || '';
    const itemIdx = items.length;
    const rawParsed = dateRaw.trim() ? Date.parse(dateRaw.trim()) : NaN;
    const nowMs = Date.now();
    let pubMs;
    if (!Number.isFinite(rawParsed) || rawParsed <= 0) {
      // Undated feed item: stagger behind dated breaking stories so it doesn't pin permanently at #1
      pubMs = nowMs - (itemIdx + 6) * 45 * 60 * 1000;
    } else if (rawParsed > nowMs + 5 * 60 * 1000) {
      // Mislabelled timezone ahead of current UTC time: place sensibly behind genuinely fresh stories
      pubMs = nowMs - (itemIdx + 4) * 30 * 60 * 1000;
    } else {
      pubMs = rawParsed;
    }

    if (pubMs < cutoffTs) continue;

    const categoryKey =
      defaultCategoryKey && defaultCategoryKey !== 'tech'
        ? defaultCategoryKey
        : detectRigidCategoryKey(title, effectiveSourceName, defaultCategoryKey, url);

    items.push({
      objectID: '',
      title,
      url,
      sourceName: effectiveSourceName,
      defaultTopic,
      categoryKey,
      points: options.isCustomDeveloperSource ? 220 : 92,
      numComments: options.isCustomDeveloperSource ? 75 : 34,
      rssSummary,
      storyText: rssSummary,
      extractedImage,
      isDirectEditorialFeed: true,
      isCustomDeveloperSource: Boolean(options.isCustomDeveloperSource),
      publishedAt: pubMs,
      createdAt: pubMs,
    });
  }
  return items;
}

function parseJsonFeedItems(jsonText, sourceName, defaultTopic = '', defaultCategoryKey = '', options = {}) {
  try {
    const data = JSON.parse(jsonText);
    const list = Array.isArray(data?.items) ? data.items : [];
    const maxAgeMs = Number(options.maxAgeMs) || NEWS_MAX_AGE_MS;
    const cutoffTs = Date.now() - maxAgeMs;
    const baseUrl = options.baseUrl || data?.home_page_url || '';
    const items = [];
    for (const entry of list.slice(0, 15)) {
      const title = stripHtmlTags(String(entry.title || '')).replace(/\s+/g, ' ').trim();
      const url = resolveMaybeRelativeUrl(entry.url || entry.external_url || entry.id || '', baseUrl);
      if (!title || !url) continue;
      const pubRaw = entry.date_published || entry.date_modified || '';
      const parsedMs = Date.parse(pubRaw) || Date.now();
      const pubMs = parsedMs > Date.now() + 60000 ? Date.now() : parsedMs;
      if (pubMs < cutoffTs) continue;
      const summary = stripHtmlTags(String(entry.summary || entry.content_text || entry.content_html || ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 620);
      const img = resolveMaybeRelativeUrl(entry.image || entry.banner_image || '', url);
      const extractedImage = isReliableNewsImageUrl(img) ? img : '';
      const categoryKey =
        defaultCategoryKey && defaultCategoryKey !== 'tech'
          ? defaultCategoryKey
          : detectRigidCategoryKey(title, sourceName, defaultCategoryKey, url);
      items.push({
        objectID: '',
        title,
        url,
        sourceName,
        defaultTopic,
        categoryKey,
        points: options.isCustomDeveloperSource ? 220 : 92,
        numComments: options.isCustomDeveloperSource ? 75 : 34,
        rssSummary: summary,
        storyText: summary,
        extractedImage,
        isDirectEditorialFeed: true,
        isCustomDeveloperSource: Boolean(options.isCustomDeveloperSource),
        publishedAt: pubMs,
        createdAt: pubMs,
      });
    }
    return items;
  } catch (e) {
    return [];
  }
}

function extractFeedLinksFromHtml(htmlText, pageUrl) {
  if (!htmlText || typeof htmlText !== 'string') return [];
  const discovered = [];
  const seen = new Set();
  const linkTags = htmlText.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    if (!/rel=["'][^"']*alternate[^"']*["']/i.test(tag)) continue;
    if (!/type=["']application\/(?:rss\+xml|atom\+xml|feed\+json|xml|json)["']/i.test(tag)) continue;
    const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
    if (hrefMatch && hrefMatch[1]) {
      const resolved = resolveMaybeRelativeUrl(hrefMatch[1], pageUrl);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        discovered.push(resolved);
      }
    }
  }
  return discovered;
}

function extractArticlesFromHtmlPage(htmlText, pageUrl, sourceName, defaultTopic = '', defaultCategoryKey = '', options = {}) {
  if (!htmlText || typeof htmlText !== 'string') return [];
  const items = [];
  const seenUrls = new Set();
  let pageHost = '';
  try {
    pageHost = new URL(pageUrl).hostname.replace(/^www\./i, '');
  } catch (e) {}

  // Match headings with anchor links or article anchors
  const anchorRegex = /<(?:h1|h2|h3|article)[^>]*>[\s\S]{0,220}?<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>|<a[^>]+href=["']([^"'#]+)["'][^>]*>\s*<(?:h1|h2|h3)[^>]*>([\s\S]*?)<\/(?:h1|h2|h3)>/gi;
  let match;
  const now = Date.now();
  while ((match = anchorRegex.exec(htmlText)) !== null && items.length < 10) {
    const rawHref = match[1] || match[3] || '';
    const rawTitle = match[2] || match[4] || '';
    const title = stripHtmlTags(decodeHtmlEntities(rawTitle)).replace(/\s+/g, ' ').trim();
    const url = resolveMaybeRelativeUrl(rawHref, pageUrl);
    if (!url || !title || title.length < 22 || title.length > 180) continue;
    if (seenUrls.has(url) || url === pageUrl) continue;
    if (/\b(sign in|log in|subscribe|privacy|terms|cookie|contact|about us|advertise|careers)\b/i.test(title)) continue;
    try {
      const host = new URL(url).hostname.replace(/^www\./i, '');
      if (pageHost && host !== pageHost && !host.endsWith('.' + pageHost)) continue;
    } catch (e) {
      continue;
    }
    seenUrls.add(url);
    const categoryKey =
      defaultCategoryKey && defaultCategoryKey !== 'tech'
        ? defaultCategoryKey
        : detectRigidCategoryKey(title, sourceName, defaultCategoryKey, url);
    items.push({
      objectID: '',
      title,
      url,
      sourceName,
      defaultTopic,
      categoryKey,
      points: options.isCustomDeveloperSource ? 210 : 85,
      numComments: options.isCustomDeveloperSource ? 65 : 28,
      rssSummary: `${title} — Featured coverage from ${sourceName}.`,
      storyText: `${title} — Featured coverage from ${sourceName}.`,
      extractedImage: '',
      isDirectEditorialFeed: true,
      isCustomDeveloperSource: Boolean(options.isCustomDeveloperSource),
      publishedAt: now - items.length * 18 * 60 * 1000,
      createdAt: now - items.length * 18 * 60 * 1000,
    });
  }
  return items;
}

async function fetchTextWithTimeout(url, timeoutMs = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PaperFlowNewsReader/1.0; +https://paperflow.hs.vc)',
        Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, text/html, */*',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, statusText: res.statusText, finalUrl: res.url || url, text, contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

async function discoverAndFetchFeed(rawUrl, sourceName = 'Custom Source', defaultTopic = '', categoryKey = '', options = {}) {
  const normalizedUrl = normalizeSourceInputUrl(rawUrl);
  if (!normalizedUrl) {
    throw new Error('Please enter a valid HTTP or HTTPS URL.');
  }
  const parseOpts = {
    maxAgeMs: options.maxAgeMs || 30 * 24 * 60 * 60 * 1000,
    isCustomDeveloperSource: options.isCustomDeveloperSource !== false,
    baseUrl: normalizedUrl,
  };

  const primary = await fetchTextWithTimeout(normalizedUrl, options.timeoutMs || 6000);
  if (!primary.ok) {
    throw new Error(`Source responded with HTTP ${primary.status} (${primary.statusText || 'Error'})`);
  }

  const trimmed = (primary.text || '').trim();
  const effectiveUrl = primary.finalUrl || normalizedUrl;
  parseOpts.baseUrl = effectiveUrl;

  // 1. Check JSON Feed
  if (trimmed.startsWith('{') && (primary.contentType.includes('json') || trimmed.includes('"items"'))) {
    const jsonItems = parseJsonFeedItems(trimmed, sourceName, defaultTopic, categoryKey, parseOpts);
    if (jsonItems.length > 0) {
      return { feedUrl: effectiveUrl, items: jsonItems, discovered: false, mode: 'json' };
    }
  }

  // 2. Check RSS / Atom XML
  if (/<(?:rss|feed|rdf:RDF)\b/i.test(trimmed) || /<(?:item|entry)\b/i.test(trimmed)) {
    const xmlItems = parseRssOrAtomItems(trimmed, sourceName, defaultTopic, categoryKey, parseOpts);
    if (xmlItems.length > 0 || /<(?:rss|feed|rdf:RDF)\b/i.test(trimmed)) {
      return { feedUrl: effectiveUrl, items: xmlItems, discovered: false, mode: 'xml' };
    }
  }

  // 3. HTML webpage given: auto-discover RSS/Atom <link rel="alternate"> or common feed paths
  const candidateFeedUrls = extractFeedLinksFromHtml(trimmed, effectiveUrl);
  try {
    const u = new URL(effectiveUrl);
    const baseNoSlash = effectiveUrl.replace(/\/+$/, '');
    const commonPaths = [
      `${baseNoSlash}/feed/`,
      `${baseNoSlash}/rss.xml`,
      `${baseNoSlash}/feed.xml`,
      `${u.origin}/feed/`,
      `${u.origin}/rss.xml`,
      `${u.origin}/atom.xml`,
    ];
    for (const c of commonPaths) {
      if (!candidateFeedUrls.includes(c)) candidateFeedUrls.push(c);
    }
  } catch (e) {}

  for (const candUrl of candidateFeedUrls.slice(0, 5)) {
    try {
      const sub = await fetchTextWithTimeout(candUrl, 3800);
      if (!sub.ok) continue;
      const subTrimmed = (sub.text || '').trim();
      const subOpts = { ...parseOpts, baseUrl: sub.finalUrl || candUrl };
      if (subTrimmed.startsWith('{')) {
        const jItems = parseJsonFeedItems(subTrimmed, sourceName, defaultTopic, categoryKey, subOpts);
        if (jItems.length > 0) {
          return { feedUrl: sub.finalUrl || candUrl, items: jItems, discovered: true, mode: 'json' };
        }
      }
      if (/<(?:rss|feed|rdf:RDF|item|entry)\b/i.test(subTrimmed)) {
        const xItems = parseRssOrAtomItems(subTrimmed, sourceName, defaultTopic, categoryKey, subOpts);
        if (xItems.length > 0) {
          return { feedUrl: sub.finalUrl || candUrl, items: xItems, discovered: true, mode: 'xml' };
        }
      }
    } catch (e) {}
  }

  // 4. Last-resort HTML article headline extraction for websites without an exposed RSS feed
  const htmlItems = extractArticlesFromHtmlPage(trimmed, effectiveUrl, sourceName, defaultTopic, categoryKey, parseOpts);
  if (htmlItems.length > 0) {
    return { feedUrl: effectiveUrl, items: htmlItems, discovered: false, mode: 'html' };
  }

  return { feedUrl: effectiveUrl, items: [], discovered: false, mode: 'empty' };
}

function getGuaranteedMultiSectorSeedArticles() {
  const now = Date.now();
  const hr = 3600 * 1000;
  return [
    {
      title: 'Christopher Nolan’s Next IMAX Epic Locks Principal Cast as Practical Set Construction Begins',
      url: 'https://variety.com/2026/film/news/christopher-nolan-imax-epic-production-update/',
      sourceName: 'Variety Hollywood',
      categoryKey: 'hollywood',
      defaultTopic: 'Hollywood Cinema',
      topicTags: ['Hollywood Cinema', 'Cinema & Film'],
      publishedAt: now - 2 * hr,
      rssSummary: 'Universal Pictures and Christopher Nolan have officially locked the ensemble cast and custom 65mm IMAX camera rigs for his upcoming theatrical event film.',
      bodyParagraphs: [
        'Universal Pictures and Christopher Nolan have officially locked the ensemble cast and custom 65mm IMAX camera rigs for his upcoming theatrical event film, with massive practical sets already rising across three continents. Following the historic billion-dollar triumph of Oppenheimer, studio executives granted Nolan unprecedented creative autonomy and a dedicated theatrical window.',
        'Cinematographer Hoyte van Hoytema confirmed that the production is debuting newly engineered lighter-weight IMAX film housings capable of capturing intimate handheld dialogue scenes without sacrificing 18K-equivalent analog resolution. Sound designers are simultaneously testing a revised theatrical mix protocol so dialogue remains crystal-clear even during thunderous practical action sequences.',
        'For Hollywood exhibitors, the production represents the gold standard of event cinema—proving that audiences will pack premium large-format auditoriums months in advance when filmmakers commit to tangible, large-scale spectacle over generic green-screen backlots.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Denis Villeneuve Shares Update on Dune Messiah Screenplay and IMAX Desert Filming Schedule',
      url: 'https://www.hollywoodreporter.com/movies/movie-news/dune-messiah-filming-update-villeneuve/',
      sourceName: 'The Hollywood Reporter',
      categoryKey: 'hollywood',
      defaultTopic: 'Hollywood Cinema',
      topicTags: ['Hollywood Cinema', 'Cinema & Film'],
      publishedAt: now - 9 * hr,
      rssSummary: 'Director Denis Villeneuve revealed that pre-visualization and costume design for the conclusion of Paul Atreides’ theatrical arc are ahead of schedule.',
      bodyParagraphs: [
        'Director Denis Villeneuve revealed that pre-visualization and costume design for the conclusion of Paul Atreides’ theatrical arc are ahead of schedule, bringing back Timothée Chalamet, Zendaya, Florence Pugh, and Anya Taylor-Joy. Rather than treating the third installment as a simple sequel, Villeneuve described the script as a dramatic philosophical reckoning that subverts traditional blockbuster tropes.',
        'Production designer Patrice Vermette and composer Hans Zimmer have already begun crafting new sonic motifs and monumental architectural miniatures for Arrakis’ imperial capital. Location scouts have secured previously unfilmed desert canyons in Jordan and Abu Dhabi to give the finale a distinct visual palette.',
        'Box office analysts project the conclusion to be one of Hollywood’s biggest global releases of the decade, cementing hard sci-fi cinema as a premier theatrical draw.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1509316975850-ff9c5deb0cd9?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Shah Rukh Khan and Sujoy Ghosh’s Action Thriller "King" Mounts Massive International Stunt Schedule',
      url: 'https://www.bollywoodhungama.com/news/bollywood/shah-rukh-khan-king-international-action-schedule/',
      sourceName: 'Bollywood Hungama',
      categoryKey: 'bollywood',
      defaultTopic: 'Bollywood Cinema',
      topicTags: ['Bollywood Cinema', 'Cinema & Film'],
      publishedAt: now - 3 * hr,
      rssSummary: 'Red Chillies Entertainment has assembled an international team of stunt coordinators across Europe and Mumbai for Shah Rukh Khan’s gritty new action drama.',
      bodyParagraphs: [
        'Red Chillies Entertainment has assembled an international team of stunt coordinators across Europe and Mumbai for Shah Rukh Khan’s gritty new action drama "King", co-starring Suhana Khan and Abhishek Bachchan as a formidable antagonist. Unlike glossy espionage spectacles, the film leans into raw, grounded hand-to-hand choreography and high-speed urban chases.',
        'Insiders close to the production note that Siddharth Anand is overseeing the large-scale action blocks while director Sujoy Ghosh anchors the taut emotional cat-and-mouse narrative. Custom anamorphic lenses and practical pyrotechnics are being used to give every set-piece a visceral theatrical punch.',
        'Trade analysts across India and the diaspora already rank "King" as Bollywood’s hottest upcoming theatrical juggernaut, with overseas distribution rights commanding record advances.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Ranbir Kapoor, Sai Pallavi & Yash’s Magnum Opus "Ramayana" Completes Epic IMAX Battle Sequences',
      url: 'https://indianexpress.com/section/entertainment/bollywood/ramayana-ranbir-kapoor-yash-imax-schedule/',
      sourceName: 'Indian Express Bollywood',
      categoryKey: 'bollywood',
      defaultTopic: 'Bollywood Cinema',
      topicTags: ['Bollywood Cinema', 'Cinema & Film'],
      publishedAt: now - 11 * hr,
      rssSummary: 'Director Nitesh Tiwari and Oscar-winning VFX studio DNEG have wrapped a landmark filming block for Part One of the pan-India cinematic adaptation.',
      bodyParagraphs: [
        'Director Nitesh Tiwari and Oscar-winning VFX studio DNEG have wrapped a landmark filming block for Part One of the pan-India cinematic adaptation starring Ranbir Kapoor as Lord Rama, Sai Pallavi as Sita, and Yash as Ravana. Filmed specifically for IMAX auditoriums, the production combines sprawling physical palace sets in Mumbai with cutting-edge virtual production volumes.',
        'In a historic musical collaboration, Academy Award winners Hans Zimmer and A.R. Rahman are co-composing the orchestral and classical Indian score, blending ancient Vedic instrumentation with thunderous cinematic brass.',
        'Exhibitors across India, North America, and the UK expect the two-part epic to redefine the global scale of Indian cinema.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1570168007204-dfb528c6958f?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Marvel Studios’ "Avengers: Doomsday" Unveils Practical Latveria Sets as Russo Brothers Tease Robert Downey Jr.’s Doctor Doom',
      url: 'https://collider.com/avengers-doomsday-doctor-doom-russo-brothers-set-update/',
      sourceName: 'Marvel & Collider',
      categoryKey: 'marvel',
      defaultTopic: 'Marvel & MCU',
      topicTags: ['Marvel & MCU'],
      publishedAt: now - 1.5 * hr,
      rssSummary: 'Joe and Anthony Russo are building massive physical castle interiors at Pinewood Studios as Robert Downey Jr. steps into the armor of Victor Von Doom.',
      bodyParagraphs: [
        'Joe and Anthony Russo are building massive physical castle interiors and forge environments at Pinewood Studios as Robert Downey Jr. steps into the armor of Victor Von Doom for Marvel Studios’ "Avengers: Doomsday". Kevin Feige confirmed that the Fantastic Four, the X-Men, and Earth’s Mightiest Heroes will collide directly with Doom’s sovereign vision for the multiverse.',
        'Rather than relying on digital helmets, Marvel’s legacy effects team has fabricated multiple hand-forged titanium-alloy masks and cloaks so Downey’s physical performance carries the same tactile weight that made Infinity War and Endgame cultural landmarks.',
        'Screenwriter Stephen McFeely structured the screenplay around Victor Von Doom as the central protagonist of the narrative—similar to how Thanos drove Infinity War—setting the stage for "Avengers: Secret Wars".'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1635805737707-575885ab0820?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Spider-Man: Brand New Day Locks Street-Level MCU Crossover Before Avengers: Secret Wars',
      url: 'https://www.hollywoodreporter.com/movies/movie-news/spider-man-4-marvel-brand-new-day-update/',
      sourceName: 'Marvel Insider',
      categoryKey: 'marvel',
      defaultTopic: 'Marvel & MCU',
      topicTags: ['Marvel & MCU'],
      publishedAt: now - 7 * hr,
      rssSummary: 'Tom Holland and director Destin Daniel Cretton are bringing practical swinging stunts back to the streets of New York for Peter Parker’s next chapter.',
      bodyParagraphs: [
        'Tom Holland and director Destin Daniel Cretton are bringing high-velocity practical wirework and rooftop stunt choreography back to the streets of New York for "Spider-Man: Brand New Day". Following the memory-wiping finale of No Way Home, Peter Parker operates entirely on his own with a hand-stitched classic red-and-blue suit.',
        'Stunt coordinators from Shang-Chi have designed continuous single-take combat sequences that showcase Spider-Man’s agility and spider-sense in tight urban environments alongside key Marvel street-level heroes.',
        'Fans have praised Marvel Studios’ decision to ground Peter’s emotional journey before he is pulled into the cosmic battlefields of Avengers: Doomsday.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1608889175123-8ee362201f81?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Mind-Blowing Fact: Sharks Are Older Than Both Saturn’s Rings and Trees on Planet Earth',
      url: 'https://www.smithsonianmag.com/smart-news/sharks-older-than-trees-and-saturns-rings/',
      sourceName: 'Smithsonian Facts',
      categoryKey: 'facts',
      defaultTopic: 'Mind-Blowing Facts',
      topicTags: ['Mind-Blowing Facts'],
      publishedAt: now - 4 * hr,
      rssSummary: 'Paleontological records and Cassini spacecraft data confirm that sharks patrolled Earth’s oceans 450 million years ago—long before the first tree or Saturn’s icy rings existed.',
      bodyParagraphs: [
        'When we picture ancient history, trees and Saturn’s iconic rings feel like permanent fixtures of nature. Yet paleontological fossil scales prove that sharks have been swimming in Earth’s oceans for roughly 450 million years, whereas the earliest true tree species (Archaeopteris) did not evolve until about 350 million years ago—giving sharks a 100-million-year head start.',
        'Even more astonishing is data from NASA’s Cassini spacecraft, which measured the mass and micrometeoroid darkening of Saturn’s rings. Astrophysicists concluded that Saturn’s bright icy rings formed between 10 million and 100 million years ago when an icy moon was torn apart by gravity—meaning dinosaurs and sharks swam under a sky where Saturn had no rings at all.',
        'Having survived four of the "Big Five" mass extinction events—including the Permian-Triassic "Great Dying" that wiped out 96% of marine species—sharks remain one of evolution’s most resilient masterpieces.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1560275619-4662e36fa65c?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Bizarre Fact: A Single Teaspoon of Neutron Star Material Weighs More Than Every Car on Earth Combined',
      url: 'https://www.nasa.gov/universe/neutron-stars-extreme-density-facts/',
      sourceName: 'Cosmic Facts & Trivia',
      categoryKey: 'facts',
      defaultTopic: 'Mind-Blowing Facts',
      topicTags: ['Mind-Blowing Facts'],
      publishedAt: now - 12 * hr,
      rssSummary: 'When a massive star collapses into a city-sized sphere just 12 miles across, gravity crushes protons and electrons together into matter of almost unimaginable density.',
      bodyParagraphs: [
        'Atoms are 99.9999999% empty space—if the nucleus of a hydrogen atom were the size of a marble on the 50-yard line of a football stadium, its electrons would be buzzing outside the stadium’s upper deck. When a giant star goes supernova and collapses into a neutron star, gravity crushes all of that empty space out of existence.',
        'The result is a sphere roughly 20 kilometers (12 miles) wide—the size of Manhattan—packing more mass than our entire Sun. A single sugar-cube or teaspoon of neutron star matter weighs approximately 4 billion tons on Earth, heavier than Mount Everest or every automobile ever manufactured by humanity.',
        'Some neutron stars, known as millisecond pulsars, also spin at up to 716 rotations per second—faster than a kitchen blender blade—while whipping magnetic fields trillions of times stronger than Earth’s.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'James Webb Space Telescope Detects Carbon-Rich Atmosphere Molecules Around Habitable-Zone Super-Earth',
      url: 'https://www.nasa.gov/missions/webb/jwst-exoplanet-atmosphere-discovery/',
      sourceName: 'NASA & ScienceDaily',
      categoryKey: 'science',
      defaultTopic: 'Science & Discovery',
      topicTags: ['Science & Discovery'],
      publishedAt: now - 2.5 * hr,
      rssSummary: 'Spectroscopic observations from JWST’s Near-Infrared Spectrograph have identified methane, carbon dioxide, and water vapor signatures on a temperate rocky world.',
      bodyParagraphs: [
        'Astronomers using the James Webb Space Telescope’s Near-Infrared Spectrograph (NIRSpec) have captured the sharpest transmission spectrum yet of a temperate sub-Neptune/super-Earth orbiting within its star’s habitable zone. By analyzing starlight filtered through the planet’s upper atmosphere during transit, researchers confirmed strong absorption bands of methane and carbon dioxide alongside water vapor.',
        'Crucially, the ratio of carbon molecules to scarce ammonia points toward a deep liquid water ocean beneath a hydrogen-rich atmosphere—a class of worlds astronomers call "Hycean" planets.',
        'Follow-up transit observations scheduled over the coming months will test for dimethyl sulfide and other disequilibrium gases that on Earth are produced almost exclusively by marine life.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Grand Theft Auto VI Technical Breakdown: How Rockstar’s RAGE 9 Engine Simulates Living Vice City Crowds & Water Physics',
      url: 'https://www.polygon.com/gaming/gta-6-rage-9-engine-physics-vice-city-breakdown/',
      sourceName: 'Polygon Gaming',
      categoryKey: 'games',
      defaultTopic: 'Gaming & Esports',
      topicTags: ['Gaming & Esports'],
      publishedAt: now - 1.8 * hr,
      rssSummary: 'Graphics engineers analyzing Rockstar Games’ latest Vice City footage highlight real-time wave fluid dynamics, per-strand hair physics, and autonomous NPC routines.',
      bodyParagraphs: [
        'Rockstar Games’ overhaul of its proprietary RAGE 9 engine for Grand Theft Auto VI represents a generational leap in open-world simulation across Leonida and Vice City. Technical analysis reveals a unified ray-traced global illumination pipeline running alongside a physically based ocean and wake solver that calculates real-time surf, boat displacement, and storm surges.',
        'Unlike previous open-world titles where pedestrians spawn with simple walk loops, GTA VI pairs procedural animation blending with localized AI behavior trees—allowing hundreds of beachgoers, traffic drivers, and nightlife crowds to react dynamically to weather shifts, music, and player chaos.',
        'Console hardware architects note that streaming such dense asset variety without loading screens pushes custom SSD decompression hardware to its absolute limits.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1511512578047-dfb367046420?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Nintendo Switch 2 & Next-Gen Handheld Showdown: Custom NVIDIA DLSS Upscaling Tested in Open-World Titles',
      url: 'https://www.gamespot.com/articles/next-gen-handheld-dlss-ray-tracing-performance/',
      sourceName: 'GameSpot',
      categoryKey: 'games',
      defaultTopic: 'Gaming & Esports',
      topicTags: ['Gaming & Esports'],
      publishedAt: now - 8 * hr,
      rssSummary: 'Dedicated Tensor cores inside the new portable silicon allow handheld games to output crisp 1080p handheld and 4K docked visuals without draining battery life.',
      bodyParagraphs: [
        'Hands-on technical benchmarks of next-generation portable gaming hardware demonstrate how hardware-accelerated AI upscaling has transformed handheld gaming. By rendering internal frames at 540p or 720p and reconstructing sharp edges via dedicated Tensor cores, demanding third-party engines maintain locked 60fps frame rates at a fraction of traditional wattage.',
        'Developers porting flagship RPGs and action titles noted that expanded 12GB LPDDR5X memory bandwidth eliminates the texture pop-in that plagued earlier portable consoles.',
        'With magnetic hall-effect controllers and high-refresh VRR displays becoming standard, portable gaming is rapidly closing the visual gap with living-room consoles.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Red Carpet Hotties: Sydney Sweeney, Ana de Armas & Zendaya Turn Heads in Jaw-Dropping Couture at Global Premiere Gala',
      url: 'https://pagesix.com/style/red-carpet-glamour-sydney-sweeney-ana-de-armas-zendaya-couture/',
      sourceName: 'Vogue & Page Six Glamour',
      categoryKey: 'hotties',
      defaultTopic: 'Hotties & Glamour Icons',
      topicTags: ['Hotties & Glamour Icons'],
      publishedAt: now - 1.2 * hr,
      rssSummary: 'Flashbulbs went into overdrive as Hollywood’s hottest leading ladies stepped onto the premiere carpet in custom archival metallic gowns and sculpted silhouettes.',
      bodyParagraphs: [
        'Flashbulbs went into overdrive this week as Sydney Sweeney, Ana de Armas, and Zendaya dominated the global premiere red carpet in back-to-back showstopping couture looks that immediately set social media ablaze. Sweeney channeled classic bombshell glamour in a custom liquid-silver corseted gown, while Ana de Armas stunned in a daring velvet high-slit silhouette.',
        'Stylists behind the scenes revealed that each look took over 400 hours of hand-beading in Paris and Milan ateliers, blending vintage Hollywood siren aesthetics with bold modern tailoring. Within minutes of their arrival, high-resolution portrait reels racked up tens of millions of views across fashion and pop-culture feeds.',
        'Fashion editors hailed the evening as an instant hall-of-fame red carpet moment, proving once again why this trio reigns supreme as cinema’s ultimate style and glamour icons.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Bollywood & Global Glamour Icons: Deepika Padukone, Disha Patani & Kiara Advani Set Temperature Soaring in High-Fashion Editorial',
      url: 'https://www.vogue.com/article/bollywood-glamour-icons-high-fashion-photoshoot/',
      sourceName: 'GQ & Vogue Glamour',
      categoryKey: 'hotties',
      defaultTopic: 'Hotties & Glamour Icons',
      topicTags: ['Hotties & Glamour Icons'],
      publishedAt: now - 5.5 * hr,
      rssSummary: 'From golden-hour Mediterranean resort shoots to dazzling Mumbai couture runways, Bollywood’s hottest stars deliver pure charisma in the season’s most viral cover series.',
      bodyParagraphs: [
        'Bollywood’s reigning glamour queens—Deepika Padukone, Disha Patani, and Kiara Advani—have set the internet on fire with a breathtaking new high-fashion editorial and runway showcase. Shot on location with dramatic golden-hour lighting, the feature pairs shimmering sculpted resort wear with bold haute couture.',
        'Disha Patani’s effortlessly toned athletic aesthetic and Kiara Advani’s sleek backless emerald couture look dominated trending charts within hours, while Deepika Padukone commanded the international spotlight in custom Cartier jewels and structured monochrome tailoring.',
        'Pop-culture commentators note that the crossover appeal of Indian cinema’s top stars at global fashion weeks and luxury houses has never been hotter.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'CERN Superconducting Tokamak & Fusion Labs Achieve Record Plasma Confinement Stability',
      url: 'https://www.sciencedaily.com/releases/2026/03/magnetic-fusion-plasma-confinement-record.htm',
      sourceName: 'ScienceDaily Physics',
      categoryKey: 'science',
      defaultTopic: 'Science & Discovery',
      topicTags: ['Science & Discovery'],
      publishedAt: now - 6 * hr,
      rssSummary: 'High-temperature superconducting magnets have sustained net-positive thermal plasma confinement without edge instabilities for a record duration.',
      bodyParagraphs: [
        'Experimental physicists working with next-generation high-temperature superconducting (HTS) tokamak coils have achieved a major milestone in magnetic fusion confinement, suppressing edge-localized plasma instabilities that previously eroded reactor walls.',
        'By pairing real-time magnetic field shaping with millimeter-wave gyrotron heating, the chamber sustained a 100-million-degree Celsius deuterium plasma core at unprecedented pressure density.',
        'Materials scientists note that compact REBCO superconducting tape magnets allow commercial-scale fusion demonstrators to be built at a fraction of the footprint of legacy facilities.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1532094349884-543bc11b234d?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Frontier Reasoning Models & Multi-Agent Coding Workflows Cut Complex Repository Bug Resolution Time in Half',
      url: 'https://www.theverge.com/ai-artificial-intelligence/frontier-reasoning-models-autonomous-coding-benchmarks',
      sourceName: 'The Verge AI',
      categoryKey: 'ai',
      defaultTopic: 'LLMs & Foundation Models',
      topicTags: ['AI Agents & Coding', 'LLMs & Foundation Models'],
      publishedAt: now - 1.4 * hr,
      rssSummary: 'New test-time compute scaling and sandboxed tool execution allow frontier AI models to verify patches across multi-thousand-file codebases.',
      bodyParagraphs: [
        'Engineering teams adopting test-time compute scaling and autonomous agentic coding loops report a dramatic leap in real-world repository maintenance. Rather than generating single-shot code completions, modern reasoning models spin up isolated test sandboxes, inspect stack traces, and iteratively verify multi-file refactors before proposing a pull request.',
        'Benchmarks across production open-source repositories show that combining long-context retrieval with deterministic compiler feedback eliminates over 70% of hallucinated API calls.',
        'Senior staff engineers emphasize that human architectural review remains essential, shifting developer focus from boilerplate debugging to system design and verification.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1677442136019-21780ecad995?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Open-Weights Multimodal Vision-Language Models Now Run Locally on Consumer GPUs at 90 Tokens Per Second',
      url: 'https://techcrunch.com/2026/03/open-weights-multimodal-llm-local-gpu-inference/',
      sourceName: 'TechCrunch AI',
      categoryKey: 'ai',
      defaultTopic: 'LLMs & Foundation Models',
      topicTags: ['LLMs & Foundation Models'],
      publishedAt: now - 4.5 * hr,
      rssSummary: ' native 4-bit quantization and speculative decoding let developers run frontier-grade vision and audio reasoning entirely offline.',
      bodyParagraphs: [
        'A new wave of open-weights multimodal foundation models has shattered the barrier between cloud-only AI and local on-device inference. Utilizing native FP4/INT4 quantization-aware training and speculative draft decoding, a 32-billion-parameter vision-language model now runs smoothly on a single 24GB consumer GPU or unified-memory laptop.',
        'Developers can feed high-resolution UI screenshots, PDF schematics, and live audio streams directly into local inference servers with zero network latency and complete data privacy.',
        'Open-source maintainers have already landed Day-0 support across llama.cpp, vLLM, and MLX, sparking a surge of local-first desktop agents.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Next-Gen 2nm Gate-All-Around Silicon & HBM4 Memory Architecture Deliver 2.4x Memory Bandwidth Leap',
      url: 'https://arstechnica.com/gadgets/2026/03/2nm-gate-all-around-silicon-hbm4-bandwidth-deep-dive/',
      sourceName: 'Ars Technica Hardware',
      categoryKey: 'tech',
      defaultTopic: 'GPUs, Chips & Hardware',
      topicTags: ['GPUs, Chips & Hardware'],
      publishedAt: now - 2.2 * hr,
      rssSummary: 'Backside power delivery and 2048-bit HBM4 memory stacks are reshaping both data center accelerators and ultra-thin workstation laptops.',
      bodyParagraphs: [
        'Semiconductor foundries have begun volume wafer production on 2-nanometer Gate-All-Around (GAA) nanosheet transistors paired with backside power delivery networks. By routing power delivery underneath the silicon wafer rather than competing with signal interconnects on top, chip architects have reduced voltage droop and boosted clock-per-watt efficiency by 28%.',
        'Simultaneously, JEDEC-standardized HBM4 memory stacks double the interface width to 2048 bits per stack, breaking the memory-bandwidth wall that has bottlenecked high-performance computing.',
        'Hardware analysts expect these advances to trickle down into consumer desktop GPUs and fanless ARM/x86 laptops over the next product cycle.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1518770660439-4636190af475?auto=format&fit=crop&w=1200&q=80'
    },
    {
      title: 'Linux Kernel Landed Rust-Based NVMe & Network Drivers Alongside Post-Quantum TLS Cryptography Defaults',
      url: 'https://arstechnica.com/information-technology/2026/03/linux-kernel-rust-drivers-post-quantum-tls/',
      sourceName: 'Ars Technica Systems',
      categoryKey: 'tech',
      defaultTopic: 'Systems, Cloud & Security',
      topicTags: ['Systems, Cloud & Security'],
      publishedAt: now - 6.8 * hr,
      rssSummary: 'Memory-safe kernel subsystems and hybrid ML-KEM key exchange are now enabled across major cloud and enterprise Linux distributions.',
      bodyParagraphs: [
        'The latest mainline Linux kernel release marks a watershed moment for systems programming, graduating multiple Rust-authored storage and network driver abstractions from experimental status into production defaults. Benchmarks confirm zero throughput or tail-latency overhead compared to legacy C equivalents while eliminating entire classes of buffer-overflow vulnerabilities.',
        'In parallel, major cloud providers and browser vendors have enabled hybrid post-quantum key exchange (X25519MLKEM768) by default across TLS 1.3 handshakes to defend against harvest-now, decrypt-later attacks.',
        'Infrastructure engineers praise the release as one of the most consequential security and reliability upgrades of the decade.'
      ],
      imageUrl: 'https://images.unsplash.com/photo-1558494949-ef010cbdcc31?auto=format&fit=crop&w=1200&q=80'
    }
  ];
}

const DEFAULT_RELIABLE_RSS_FEEDS = [
  // Tech, Chips & Cyber
  { id: 'def_verge', name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml', defaultTopic: 'Tech & AI', categoryKey: 'tech', isDefault: true },
  { id: 'def_arstechnica', name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/technology-lab', defaultTopic: 'Tech & AI', categoryKey: 'tech', isDefault: true },
  { id: 'def_techcrunch', name: 'TechCrunch Tech', url: 'https://techcrunch.com/feed/', defaultTopic: 'Tech & AI', categoryKey: 'tech', isDefault: true },
  // AI & Frontier Models (dedicated verified feeds so AI is equally represented)
  { id: 'def_techcrunch_ai', name: 'TechCrunch AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/', defaultTopic: 'AI & Frontier Models', categoryKey: 'ai', isDefault: true },
  { id: 'def_gnews_ai', name: 'AI Breaking Desk', url: 'https://news.google.com/rss/search?q=(OpenAI+OR+Anthropic+OR+Gemini+OR+Claude+OR+NVIDIA+AI)+when:7d&hl=en-US&gl=US&ceid=US:en', defaultTopic: 'AI & Frontier Models', categoryKey: 'ai', isDefault: true },
  // Hollywood Cinema
  { id: 'def_variety', name: 'Variety Hollywood', url: 'https://variety.com/feed/', defaultTopic: 'Hollywood Cinema', categoryKey: 'hollywood', isDefault: true },
  { id: 'def_thr', name: 'The Hollywood Reporter', url: 'https://www.hollywoodreporter.com/feed/', defaultTopic: 'Hollywood Cinema', categoryKey: 'hollywood', isDefault: true },
  // Bollywood Cinema
  { id: 'def_indianexpress_bollywood', name: 'Indian Express Bollywood', url: 'https://indianexpress.com/section/entertainment/bollywood/feed/', defaultTopic: 'Bollywood Cinema', categoryKey: 'bollywood', isDefault: true },
  { id: 'def_bollywoodhungama', name: 'Bollywood Hungama', url: 'https://www.bollywoodhungama.com/rss/news.xml', defaultTopic: 'Bollywood Cinema', categoryKey: 'bollywood', isDefault: true },
  { id: 'def_gnews_bollywood', name: 'Bollywood Wire', url: 'https://news.google.com/rss/search?q=(Bollywood+movie+OR+Shah+Rukh+Khan+OR+Ranbir+Kapoor+OR+Hindi+cinema)+when:7d&hl=en-IN&gl=IN&ceid=IN:en', defaultTopic: 'Bollywood Cinema', categoryKey: 'bollywood', isDefault: true },
  // Marvel & MCU (verified live feeds replacing 404 collider feed)
  { id: 'def_gnews_marvel', name: 'Marvel & MCU Wire', url: 'https://news.google.com/rss/search?q=(Marvel+Studios+OR+MCU+OR+Avengers+OR+Spider-Man+OR+X-Men)+when:7d&hl=en-US&gl=US&ceid=US:en', defaultTopic: 'Marvel & MCU', categoryKey: 'marvel', isDefault: true },
  // Mind-Blowing Facts & History
  { id: 'def_smithsonian', name: 'Smithsonian Smart News', url: 'https://www.smithsonianmag.com/rss/smart-news/', defaultTopic: 'Mind-Blowing Facts', categoryKey: 'facts', isDefault: true },
  { id: 'def_mentalfloss', name: 'Mental Floss Facts', url: 'https://www.mentalfloss.com/rss.xml', defaultTopic: 'Mind-Blowing Facts', categoryKey: 'facts', isDefault: true },
  { id: 'def_gnews_facts', name: 'Discovery & Oddities', url: 'https://news.google.com/rss/search?q=(archaeology+discovery+OR+ancient+mystery+OR+weird+history+OR+fascinating+fact)+when:7d&hl=en-US&gl=US&ceid=US:en', defaultTopic: 'Mind-Blowing Facts', categoryKey: 'facts', isDefault: true },
  // Science & Space
  { id: 'def_livescience', name: 'Live Science', url: 'https://www.livescience.com/feeds/all', defaultTopic: 'Science & Discovery', categoryKey: 'science', isDefault: true },
  { id: 'def_sciencedaily', name: 'ScienceDaily', url: 'https://www.sciencedaily.com/rss/top/science.xml', defaultTopic: 'Science & Discovery', categoryKey: 'science', isDefault: true },
  { id: 'def_nasa', name: 'NASA Breaking Science', url: 'https://www.nasa.gov/news-release/feed/', defaultTopic: 'Science & Discovery', categoryKey: 'science', isDefault: true },
  { id: 'def_physorg', name: 'Phys.org Science', url: 'https://phys.org/rss-feed/', defaultTopic: 'Science & Discovery', categoryKey: 'science', isDefault: true },
  // Gaming & Esports
  { id: 'def_gamespot', name: 'GameSpot News', url: 'https://www.gamespot.com/feeds/news/', defaultTopic: 'Gaming & Esports', categoryKey: 'games', isDefault: true },
  { id: 'def_ign', name: 'IGN Gaming', url: 'https://feeds.feedburner.com/ign/all', defaultTopic: 'Gaming & Esports', categoryKey: 'games', isDefault: true },
  { id: 'def_polygon', name: 'Polygon Gaming', url: 'https://www.polygon.com/rss/index.xml', defaultTopic: 'Gaming & Esports', categoryKey: 'games', isDefault: true },
  // Hotties & Glamour (strictly isolated to 18+ Hotties column on client)
  { id: 'def_pagesix', name: 'Page Six Celebrity & Glamour', url: 'https://pagesix.com/feed/', defaultTopic: 'Hotties & Glamour Icons', categoryKey: 'hotties', isDefault: true },
  { id: 'def_gnews_hotties', name: 'Glamour & Red Carpet Wire', url: 'https://news.google.com/rss/search?q=(red+carpet+glamour+OR+supermodel+photoshoot+OR+Vogue+fashion+icon)+when:7d&hl=en-US&gl=US&ceid=US:en', defaultTopic: 'Hotties & Glamour Icons', categoryKey: 'hotties', isDefault: true },
];

const CUSTOM_NEWS_SOURCES_FILE = path.join(__dirname, 'custom_news_sources.json');

function loadCustomNewsSources() {
  try {
    if (fs.existsSync(CUSTOM_NEWS_SOURCES_FILE)) {
      const raw = fs.readFileSync(CUSTOM_NEWS_SOURCES_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[NewsSources] Error loading custom sources:', err.message);
  }
  return [];
}

function saveCustomNewsSources(sources) {
  try {
    scheduleJsonWrite(CUSTOM_NEWS_SOURCES_FILE, () => sources, 120);
    return true;
  } catch (err) {
    console.error('[NewsSources] Error saving custom sources:', err.message);
    return false;
  }
}

function normalizeCategoryForBalance(catKey) {
  const k = String(catKey || 'tech').trim().toLowerCase();
  if (CORE_NEWS_CATEGORIES.includes(k)) return k;
  if (k === 'cinema') return 'hollywood';
  return 'tech';
}

function balanceNewsListEqually(items, quotaPerCategory = EQUAL_NEWS_QUOTA_PER_CATEGORY) {
  const customItems = [];
  const buckets = {};
  CORE_NEWS_CATEGORIES.forEach((cat) => {
    buckets[cat] = [];
  });

  const seenIds = new Set();
  const seenTitles = new Set();

  for (const item of items) {
    if (!item || !item.title) continue;
    const titleKey = String(item.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 64);
    const idKey = item.id || item.url || titleKey;
    if (seenIds.has(idKey) || (titleKey && seenTitles.has(titleKey))) continue;
    seenIds.add(idKey);
    if (titleKey) seenTitles.add(titleKey);

    if (item.isCustomDeveloperSource) {
      customItems.push(item);
      continue;
    }

    const bucketKey = normalizeCategoryForBalance(item.categoryKey);
    buckets[bucketKey].push(item);
  }

  const balanced = [...customItems.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).slice(0, 20)];
  for (const cat of CORE_NEWS_CATEGORIES) {
    const list = buckets[cat] || [];
    // Prefer real live RSS items over static fallback seeds, then newest first
    list.sort((a, b) => {
      const aFallback = a.isFallbackSeed ? 1 : 0;
      const bFallback = b.isFallbackSeed ? 1 : 0;
      if (aFallback !== bFallback) return aFallback - bFallback;
      return (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0);
    });
    balanced.push(...list.slice(0, quotaPerCategory));
  }

  return balanced.sort((a, b) => (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0));
}

async function fetchLiveTechArticlesSeed() {
  const liveCandidates = [];
  const seenUrls = new Set();
  const usedSeedImages = new Set();

  // 1. Direct Authentic & Reliable Top-Tier Multi-Sector Editorial Feeds (Default + Custom Developer Feeds)
  const customFeeds = loadCustomNewsSources().map(f => ({ ...f, isCustomDeveloperSource: true }));
  const allEditorialFeeds = [...DEFAULT_RELIABLE_RSS_FEEDS, ...customFeeds];

  // 2. High-velocity Hacker News Front Page & Breaking AI/Tech queries within the last 10 days
  const tenDaysAgoUnix = Math.floor((Date.now() - NEWS_MAX_AGE_MS) / 1000);
  const hnQueries = [
    `https://hn.algolia.com/api/v1/search?tags=front_page&numericFilters=created_at_i>${tenDaysAgoUnix}&hitsPerPage=12`,
    `https://hn.algolia.com/api/v1/search_by_date?query=AI&tags=story&numericFilters=points>10,created_at_i>${tenDaysAgoUnix}&hitsPerPage=10`,
  ];

  await Promise.allSettled([
    ...allEditorialFeeds.map(async (feed) => {
      try {
        let parsedItems = [];
        if (feed.isCustomDeveloperSource) {
          const result = await discoverAndFetchFeed(
            feed.url,
            feed.name,
            feed.defaultTopic,
            feed.categoryKey,
            { maxAgeMs: 30 * 24 * 60 * 60 * 1000, isCustomDeveloperSource: true, timeoutMs: 5500 }
          );
          parsedItems = result.items || [];
        } else {
          const res = await fetchTextWithTimeout(feed.url, 4800);
          if (!res.ok) return;
          parsedItems = parseRssOrAtomItems(res.text, feed.name, feed.defaultTopic, feed.categoryKey, { baseUrl: res.finalUrl || feed.url });
        }

        for (const item of parsedItems.slice(0, feed.isCustomDeveloperSource ? 10 : 12)) {
          if (!item.url || seenUrls.has(item.url)) continue;
          if (!feed.isCustomDeveloperSource && !isWithinTenDaysWindow(item.publishedAt)) continue;
          if (!isInterestingTechStory(item.title, item.url)) continue;
          seenUrls.add(item.url);
          item.isCustomDeveloperSource = Boolean(feed.isCustomDeveloperSource);
          item.categoryKey = feed.categoryKey || item.categoryKey || detectRigidCategoryKey(item.title, feed.name, feed.categoryKey, item.url);
          item.topicTags = getRigidTopicTagsForCategoryKey(item.categoryKey, item.title);
          item.imageUrl = getCuratedNewsBannerImage(item.title, item.topicTags, item.extractedImage, item.categoryKey, usedSeedImages);
          item.interestScore = computeStoryInterestScore(item) + (item.isCustomDeveloperSource ? 280 : 0);
          liveCandidates.push(item);
        }
      } catch (e) {}
    }),
    ...hnQueries.map(async (qUrl) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4200);
        const res = await fetch(qUrl, {
          headers: { 'User-Agent': 'PaperFlow-NewsBot/1.0' },
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!res.ok) return;
        const data = await res.json();
        if (data && Array.isArray(data.hits)) {
          for (const hit of data.hits.slice(0, 8)) {
            const url = hit.url;
            const title = (hit.title || '').trim();
            if (!url || !title || seenUrls.has(url)) continue;
            const pubMs = hit.created_at_i
              ? hit.created_at_i * 1000
              : hit.created_at
              ? Date.parse(hit.created_at) || Date.now()
              : Date.now();
            if (!isWithinTenDaysWindow(pubMs)) continue;
            const points = Number(hit.points || 0);
            const numComments = Number(hit.num_comments || 0);
            if (!isInterestingTechStory(title, url)) continue;
            seenUrls.add(url);
            const sourceName = extractDomainName(url);
            const categoryKey = detectRigidCategoryKey(title, sourceName, '', url);
            const topicTags = getRigidTopicTagsForCategoryKey(categoryKey, title);
            const seedObj = {
              objectID: hit.objectID || '',
              title,
              url,
              sourceName,
              categoryKey,
              points,
              numComments,
              storyText: hit.story_text ? stripHtmlTags(hit.story_text) : '',
              topicTags,
              imageUrl: getCuratedNewsBannerImage(title, topicTags, '', categoryKey, usedSeedImages),
              publishedAt: pubMs,
              createdAt: pubMs,
            };
            seedObj.interestScore = computeStoryInterestScore(seedObj);
            liveCandidates.push(seedObj);
          }
        }
      } catch (e) {}
    }),
  ]);

  // 3. Only backfill a category from static fallback seeds if live feeds returned fewer than the equal quota
  const liveCountByCategory = {};
  liveCandidates.forEach((c) => {
    const k = normalizeCategoryForBalance(c.categoryKey);
    liveCountByCategory[k] = (liveCountByCategory[k] || 0) + 1;
  });

  const guaranteedSeeds = getGuaranteedMultiSectorSeedArticles();
  const fallbackAdditions = [];
  for (const gItem of guaranteedSeeds) {
    const cat = normalizeCategoryForBalance(gItem.categoryKey);
    if ((liveCountByCategory[cat] || 0) >= EQUAL_NEWS_QUOTA_PER_CATEGORY) continue;
    if (seenUrls.has(gItem.url)) continue;
    seenUrls.add(gItem.url);
    liveCountByCategory[cat] = (liveCountByCategory[cat] || 0) + 1;
    fallbackAdditions.push({
      ...gItem,
      isFallbackSeed: true,
      // Give fallback seeds an older timestamp so genuine live synced breaking news always ranks ahead
      publishedAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
      createdAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
      interestScore: 55,
    });
  }

  return balanceNewsListEqually([...liveCandidates, ...fallbackAdditions], EQUAL_NEWS_QUOTA_PER_CATEGORY);
}

function parseJsonArrayFromText(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.articles)) return parsed.articles;
    if (parsed && Array.isArray(parsed.news)) return parsed.news;
  } catch (e) {
    const startIdx = cleaned.indexOf('[');
    const endIdx = cleaned.lastIndexOf(']');
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        const sub = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
        if (Array.isArray(sub)) return sub;
      } catch (innerErr) {}
    }
  }
  return null;
}

let inFlightNewsPromise = null;
let inFlightDeepEnrichPromise = null;

function mergeIntoAiTechNewsState(newItems, groundingSources = []) {
  if (!Array.isArray(newItems) || newItems.length === 0) return;
  const mergedMap = new Map();
  const usedMergeImages = new Set();

  for (const item of [...newItems, ...aiTechNewsState.items]) {
    if (!item || !item.id) continue;
    const itemTs = item.publishedAt || item.createdAt || item.ts || 0;
    if (!isWithinTenDaysWindow(itemTs)) continue;
    const cleanedBody = cleanRoboticPrefixes(item.body || '');
    const prev = mergedMap.get(item.id);
    const categoryKey =
      item.categoryKey ||
      prev?.categoryKey ||
      detectRigidCategoryKey(
        item.title,
        item.sourceName || '',
        defaultTopicToCategoryKey((Array.isArray(item.topicTags) && item.topicTags[0]) || item.topic || ''),
        item.linkUrl || ''
      );
    const tags = getRigidTopicTagsForCategoryKey(categoryKey, item.title);
    const candidateImg = item.extractedImage || item.imageUrl || prev?.imageUrl || '';
    const resolvedImage = getCuratedNewsBannerImage(
      item.title,
      tags,
      candidateImg,
      categoryKey,
      usedMergeImages
    );
    const normalizedItem = {
      ...item,
      body: cleanedBody,
      categoryKey,
      topic: tags[0] || 'Technology',
      topicTags: tags,
      imageUrl: resolvedImage,
    };
    if (!prev || (cleanedBody && (!prev.body || cleanedBody.length >= prev.body.length))) {
      mergedMap.set(item.id, normalizedItem);
    }
  }
  const validMerged = Array.from(mergedMap.values()).filter((it) =>
    isWithinTenDaysWindow(it.publishedAt || it.createdAt || it.ts)
  );
  // Enforce strict equality across all 9 news categories (7 per category = 63 balanced items + custom developer sources)
  aiTechNewsState.items = balanceNewsListEqually(validMerged, EQUAL_NEWS_QUOTA_PER_CATEGORY);
  aiTechNewsState.lastUpdated = Date.now();
  if (groundingSources.length > 0) {
    aiTechNewsState.groundingSources = groundingSources.slice(0, 6);
  }
}

function enrichAiTechNewsInBackground(liveSeeds) {
  if (inFlightDeepEnrichPromise || !Array.isArray(liveSeeds) || liveSeeds.length === 0) {
    return;
  }

  inFlightDeepEnrichPromise = (async () => {
    try {
      const now = Date.now();
      const seedByUrl = new Map();
      liveSeeds.forEach((s) => {
        seedByUrl.set(String(s.url || '').trim().toLowerCase(), s);
      });

      const enrichedDetailsMap = new Map();
      await Promise.allSettled(
        liveSeeds.slice(0, 32).map(async (s) => {
          const details = await fetchArticleExcerptAndDiscussion(s);
          enrichedDetailsMap.set(s.url, details);
        })
      );

      // Immediately upgrade existing items with scraped article paragraphs, verified Wikipedia/og:image & HN commentary
      const upgradedSeedItems = [];
      const usedEnrichImages = new Set();
      for (let i = 0; i < liveSeeds.length && upgradedSeedItems.length < 54; i++) {
        const s = liveSeeds[i];
        const pubMs = s.publishedAt || s.createdAt || now - i * 180000;
        if (!isWithinTenDaysWindow(pubMs)) continue;
        const categoryKey =
          s.categoryKey || detectRigidCategoryKey(s.title, s.sourceName, '', s.url);
        const fetchedDetails = enrichedDetailsMap.get(s.url) || {};
        const details = {
          ...fetchedDetails,
          bodyParagraphs:
            Array.isArray(fetchedDetails.bodyParagraphs) && fetchedDetails.bodyParagraphs.length > 0
              ? fetchedDetails.bodyParagraphs
              : Array.isArray(s.bodyParagraphs)
              ? s.bodyParagraphs
              : [],
        };
        const comprehensiveBody = buildComprehensiveSummary(s, details);
        const topicTags = getRigidTopicTagsForCategoryKey(categoryKey, s.title);
        const bannerImg = getCuratedNewsBannerImage(
          s.title,
          topicTags,
          details.extractedImage || s.extractedImage || s.imageUrl,
          categoryKey,
          usedEnrichImages
        );
        upgradedSeedItems.push({
          id: makeDeterministicNewsId(s.title, s.url),
          title: s.title.slice(0, 118),
          body: comprehensiveBody,
          imageUrl: bannerImg,
          tag: 'news',
          categoryKey,
          topic: topicTags[0] || 'Technology',
          topicTags,
          interestScore: s.interestScore || 50,
          points: s.points || 0,
          numComments: s.numComments || 0,
          alias: 'Paper Flow AI News',
          authorUsername: 'ai_news_desk',
          isAiNews: true,
          summarizedByAi: true,
          aiAttribution: 'Summarized by AI',
          linkUrl: s.url,
          linkTitle: `${s.sourceName}: ${s.title}`.slice(0, 98),
          sourceName: s.sourceName,
          groundingSources: [],
          publishedAt: pubMs,
          createdAt: pubMs,
          ts: pubMs,
        });
      }
      mergeIntoAiTechNewsState(upgradedSeedItems);

      const ai = getAiClient();
      if (!ai) return;

      const seedContext =
        liveSeeds.length > 0
          ? `\nHere are candidate live articles from authentic, reliable sources:\n` +
            liveSeeds
              .slice(0, 18)
              .map((s, i) => {
                const det = enrichedDetailsMap.get(s.url);
                const snippet = det?.metaDesc || s.rssSummary || det?.bodyParagraphs?.[0] || s.bodyParagraphs?.[0] || '';
                const bodyExtra = det?.bodyParagraphs?.[1] || s.bodyParagraphs?.[1] || '';
                const insight = det?.discussionInsights?.[0] || '';
                return `${i + 1}. "${s.title}" — Source: ${s.sourceName} (${s.points || 0} pts, ${s.numComments || 0} comments) — Published: ${new Date(
                  s.publishedAt
                ).toISOString()} — URL: ${s.url}${snippet ? ` — Lead: ${snippet.slice(0, 280)}` : ''}${bodyExtra ? ` — Detail: ${bodyExtra.slice(0, 240)}` : ''}${insight ? ` — Reader Take: ${insight.slice(0, 200)}` : ''}`;
              })
              .join('\n')
          : '';

      const prompt = `You are a seasoned, deeply knowledgeable human editor writing self-contained, deeply informative articles for Paper Flow readers across Tech, AI, Cinema (Hollywood & Bollywood), Marvel, Science, Facts, Games, and Culture.
Your goal is to make each story so complete, natural, well-explained, and engaging that the reader feels completely satisfied reading it right here on Paper Flow without needing to leave the website.
${seedContext}

WRITING STYLE RULES (CRITICAL):
1. Write like a thoughtful, articulate human journalist. Warm, lucid, specific, and conversational—never robotic, never corporate PR, and NEVER start paragraphs with emojis like 🔥 or ⚡ or labels like "Summary:" or "Why it matters:".
2. Include all the key facts, numbers, behind-the-scenes details, background context, and real-world implications so the reader gets the entire story right on the page.
3. Structure each article into 3 to 4 rich, flowing paragraphs separated by "\\n\\n":
   - Paragraph 1: What happened, who announced or discovered it, and the core context behind the story.
   - Paragraph 2: The concrete details, production or technical breakdown, numbers, or changes under the hood.
   - Paragraph 3: How fans, engineers, researchers, and industry insiders are reacting, including debates and what comes next.

Return ONLY a valid JSON array where each object has:
- "title": Clear, compelling, authentic headline (max 114 chars)
- "summary": Complete, natural 3-to-4 paragraph human-written article separated by "\\n\\n" (850 to 1,750 chars)
- "sourceName": Publisher name
- "sourceUrl": Direct https:// URL from the candidate list
- "publishedAt": ISO 8601 timestamp string
- "topic": Primary category label
- "topicTags": Array of 1 to 2 specific topic labels

Output strictly the raw JSON array and nothing else.`;

      const zeroModSafetySettings = [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
      ];

      let response;
      try {
        response = await ai.models.generateContent({
          model: 'gemini-3.8-flash',
          contents: prompt,
          config: { safetySettings: zeroModSafetySettings },
        });
      } catch (primaryErr) {
        response = await ai.models.generateContent({
          model: 'gemini-3-flash-preview',
          contents: prompt,
          config: { safetySettings: zeroModSafetySettings },
        });
      }

      const parsed = parseJsonArrayFromText(response?.text || '');
      if (Array.isArray(parsed) && parsed.length > 0) {
        const usedAiImages = new Set();
        const aiItems = parsed
          .map((item, idx) => {
            const title = String(item.title || '').trim();
            const rawSummary = cleanRoboticPrefixes(String(item.summary || '').trim());
            if (!title || !rawSummary) return null;

            let sourceUrl = String(item.sourceUrl || item.url || '').trim();
            const matchingSeed = seedByUrl.get(sourceUrl.toLowerCase()) || liveSeeds[idx];
            if (!sourceUrl || !sourceUrl.startsWith('http')) {
              if (matchingSeed?.url) sourceUrl = matchingSeed.url;
            }
            if (!sourceUrl || !sourceUrl.startsWith('http')) return null;

            const exactSeed = seedByUrl.get(sourceUrl.toLowerCase());
            let pubMs = exactSeed?.publishedAt || 0;
            if (!pubMs && item.publishedAt) {
              const parsedDate = Date.parse(String(item.publishedAt));
              if (!Number.isNaN(parsedDate) && parsedDate > 0 && parsedDate <= Date.now() + 60000) {
                pubMs = parsedDate;
              }
            }
            if (!pubMs) {
              pubMs = matchingSeed?.publishedAt || Date.now() - idx * 180000;
            }
            if (!isWithinTenDaysWindow(pubMs)) return null;

            const sourceName =
              String(item.sourceName || '').trim() || exactSeed?.sourceName || extractDomainName(sourceUrl);
            const details = enrichedDetailsMap.get(sourceUrl) || {};
            const fullSummary =
              rawSummary.length >= 420
                ? rawSummary.slice(0, 2800)
                : buildComprehensiveSummary(
                    exactSeed || { title, url: sourceUrl, sourceName },
                    details,
                    rawSummary
                  );
            const categoryKey =
              exactSeed?.categoryKey ||
              detectRigidCategoryKey(title, sourceName, '', sourceUrl);
            const topicTags = getRigidTopicTagsForCategoryKey(categoryKey, title);
            const topic = topicTags[0] || 'Technology';
            const bannerImg = getCuratedNewsBannerImage(
              title,
              topicTags,
              details.extractedImage || exactSeed?.extractedImage || exactSeed?.imageUrl,
              categoryKey,
              usedAiImages
            );

            return {
              id: makeDeterministicNewsId(exactSeed?.title || title, sourceUrl),
              title: title.slice(0, 118),
              body: fullSummary,
              imageUrl: bannerImg,
              tag: 'news',
              categoryKey,
              topic,
              topicTags,
              interestScore: (exactSeed?.interestScore || 60) + 35,
              points: exactSeed?.points || 0,
              numComments: exactSeed?.numComments || 0,
              alias: 'Paper Flow AI News',
              authorUsername: 'ai_news_desk',
              isAiNews: true,
              summarizedByAi: true,
              aiAttribution: 'Summarized by AI',
              linkUrl: sourceUrl,
              linkTitle: `${sourceName}: ${title}`.slice(0, 98),
              sourceName,
              groundingSources: [],
              publishedAt: pubMs,
              createdAt: pubMs,
              ts: pubMs,
            };
          })
          .filter(Boolean);

        mergeIntoAiTechNewsState(aiItems);
      }
    } catch (e) {
      // Background enrichment is best-effort
    } finally {
      inFlightDeepEnrichPromise = null;
    }
  })();
}

async function refreshAiTechNews(force = false) {
  const now = Date.now();
  if (
    !force &&
    aiTechNewsState.items.length >= 24 &&
    now - aiTechNewsState.lastUpdated < NEWS_REFRESH_INTERVAL_MS
  ) {
    return aiTechNewsState;
  }
  if (inFlightNewsPromise) {
    return inFlightNewsPromise;
  }

  aiTechNewsState.isRefreshing = true;

  inFlightNewsPromise = (async () => {
    try {
      const liveSeeds = await fetchLiveTechArticlesSeed();
      if (liveSeeds.length > 0) {
        const fastItems = [];
        const usedFastImages = new Set();
        for (let i = 0; i < liveSeeds.length && fastItems.length < 90; i++) {
          const s = liveSeeds[i];
          const pubMs = s.publishedAt || s.createdAt || now - i * 180000;
          const categoryKey =
            s.categoryKey || detectRigidCategoryKey(s.title, s.sourceName, '', s.url);
          const comprehensiveBody = buildComprehensiveSummary(s, {
            bodyParagraphs: Array.isArray(s.bodyParagraphs) ? s.bodyParagraphs : [],
            metaDesc: s.rssSummary || '',
          });
          const topicTags = getRigidTopicTagsForCategoryKey(categoryKey, s.title);
          const bannerImg = getCuratedNewsBannerImage(
            s.title,
            topicTags,
            s.extractedImage || s.imageUrl,
            categoryKey,
            usedFastImages
          );

          fastItems.push({
            id: makeDeterministicNewsId(s.title, s.url),
            title: s.title.slice(0, 118),
            body: comprehensiveBody,
            imageUrl: bannerImg,
            tag: 'news',
            categoryKey,
            topic: topicTags[0] || 'Technology',
            topicTags,
            interestScore: s.interestScore || 50,
            points: s.points || 0,
            numComments: s.numComments || 0,
            alias: 'Paper Flow AI News',
            authorUsername: 'ai_news_desk',
            isAiNews: true,
            isCustomDeveloperSource: Boolean(s.isCustomDeveloperSource),
            isFallbackSeed: Boolean(s.isFallbackSeed),
            summarizedByAi: true,
            aiAttribution: 'Summarized by AI',
            linkUrl: s.url,
            linkTitle: `${s.sourceName}: ${s.title}`.slice(0, 98),
            sourceName: s.sourceName,
            groundingSources: [],
            publishedAt: pubMs,
            createdAt: pubMs,
            ts: pubMs,
          });
        }

        mergeIntoAiTechNewsState(fastItems);
        // Trigger deep paragraph & Gemini enrichment asynchronously without blocking the response
        enrichAiTechNewsInBackground(liveSeeds);
      }
    } catch (err) {
      console.error('AI Tech News refresh error:', err?.message || err);
    } finally {
      aiTechNewsState.isRefreshing = false;
      inFlightNewsPromise = null;
    }

    return aiTechNewsState;
  })();

  return inFlightNewsPromise;
}

// On-demand news loading only: news refreshes when a user opens the website (zero idle polling/Firebase load)

// ── PER-USER DATABASE & AI NEWS PERSONALIZATION ENGINE ───────────────────────
const USER_PROFILES_FILE = path.join(__dirname, 'user_news_profiles.json');
let userNewsProfilesDb = {};

function loadUserNewsProfilesDb() {
  try {
    if (fs.existsSync(USER_PROFILES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(USER_PROFILES_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {}
  return {};
}

function saveUserNewsProfilesDb() {
  scheduleJsonWrite(USER_PROFILES_FILE, () => userNewsProfilesDb, 300);
}

userNewsProfilesDb = loadUserNewsProfilesDb();

const ENTITY_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'more', 'about',
  'what', 'when', 'where', 'which', 'their', 'there', 'been', 'were', 'will', 'would', 'could',
  'should', 'after', 'before', 'over', 'under', 'using', 'first', 'second', 'third', 'final',
  'new', 'how', 'why', 'its', 'are', 'was', 'not', 'but', 'you', 'all', 'can', 'has', 'just',
  'like', 'now', 'out', 'who', 'news', 'update', 'updates', 'report', 'reports', 'says', 'said',
  'reveals', 'revealed', 'gets', 'getting', 'official', 'officially', 'latest', 'breaking',
  'watch', 'video', 'review', 'reviews', 'best', 'top', 'here', 'everything', 'know', 'fans',
  'world', 'year', 'years', 'time', 'make', 'makes', 'made', 'paper', 'flow', 'editorial', 'desk',
  'story', 'stories', 'article', 'full', 'next', 'back', 'still', 'even', 'very', 'much', 'many',
  'most', 'some', 'only', 'also', 'than', 'then', 'they', 'them', 'these', 'those', 'onto',
  'amid', 'during', 'through', 'while', 'trailer', 'trailers', 'teaser', 'release', 'released',
  'releases', 'date', 'dates', 'map', 'maps', 'detail', 'details', 'season', 'episode', 'part',
  'chapter', 'guide', 'leak', 'leaks', 'leaked', 'rumor', 'rumors', 'box', 'office', 'movie',
  'movies', 'film', 'films', 'game', 'games', 'gaming', 'show', 'series', 'launch', 'launches',
  'launched', 'announce', 'announces', 'announced', 'coming', 'soon', 'today', 'week', 'month',
  'day', 'days', 'edition', 'exclusive', 'inside', 'look', 'check', 'price', 'specs', 'feature',
  'features', 'gameplay', 'interview', 'poster', 'cast', 'casting', 'sequel', 'remake', 'reboot',
  'streaming', 'online', 'free', 'download', 'deal', 'deals', 'sale', 'north', 'south', 'east',
  'west', 'american', 'indian', 'global', 'worldwide', 'roundup', 'live', 'stream', 'event'
]);

const KNOWN_ENTITY_PATTERNS = [
  { label: 'GTA 6', regex: /\b(gta\s*6|gta\s*vi|grand\s+theft\s+auto\s*(?:6|vi))\b/i, aliases: ['gta 6', 'gta vi', 'grand theft auto', 'rockstar'] },
  { label: 'Grand Theft Auto', regex: /\b(grand\s+theft\s+auto|rockstar\s+games)\b/i, aliases: ['grand theft auto', 'gta 6', 'rockstar'] },
  { label: 'PlayStation 5', regex: /\b(ps5|ps5\s+pro|playstation\s*5)\b/i, aliases: ['ps5', 'playstation 5', 'playstation'] },
  { label: 'PlayStation 6', regex: /\b(ps6|playstation\s*6)\b/i, aliases: ['ps6', 'playstation 6'] },
  { label: 'Nintendo Switch 2', regex: /\b(nintendo\s+switch\s*2|switch\s*2)\b/i, aliases: ['nintendo switch 2', 'switch 2', 'nintendo'] },
  { label: 'Elden Ring', regex: /\b(elden\s+ring|fromsoftware)\b/i, aliases: ['elden ring', 'fromsoftware'] },
  { label: 'Spider-Man', regex: /\b(spider-?man|peter\s+parker|miles\s+morales)\b/i, aliases: ['spider-man', 'spiderman'] },
  { label: 'Avengers', regex: /\b(avengers(?:\s+doomsday|\s+secret\s+wars)?|doctor\s+doom)\b/i, aliases: ['avengers', 'doomsday', 'secret wars', 'mcu'] },
  { label: 'Marvel MCU', regex: /\b(marvel\s+studios|mcu|x-men|deadpool|wolverine|fantastic\s+four|daredevil)\b/i, aliases: ['marvel', 'mcu'] },
  { label: 'Christopher Nolan', regex: /\b(christopher\s+nolan|nolan)\b/i, aliases: ['christopher nolan', 'nolan'] },
  { label: 'Dune', regex: /\b(dune\s+messiah|denis\s+villeneuve)\b/i, aliases: ['dune', 'dune messiah', 'villeneuve'] },
  { label: 'Shah Rukh Khan', regex: /\b(shah\s+rukh\s+khan|srk)\b/i, aliases: ['shah rukh khan', 'srk'] },
  { label: 'Ranbir Kapoor', regex: /\b(ranbir\s+kapoor|ramayana)\b/i, aliases: ['ranbir kapoor', 'ramayana'] },
  { label: 'OpenAI', regex: /\b(openai|chatgpt|gpt-?5|gpt-?4o|sora)\b/i, aliases: ['openai', 'chatgpt', 'gpt'] },
  { label: 'Google Gemini', regex: /\b(google\s+gemini|gemini\s+\d|deepmind)\b/i, aliases: ['gemini', 'deepmind'] },
  { label: 'Anthropic Claude', regex: /\b(anthropic|claude\s+\d|claude\s+code)\b/i, aliases: ['anthropic', 'claude'] },
  { label: 'NVIDIA', regex: /\b(nvidia|rtx\s*\d{4}|blackwell|rubin|cuda)\b/i, aliases: ['nvidia', 'rtx'] },
  { label: 'Apple iPhone', regex: /\b(iphone\s*\d+|apple\s+silicon|ios\s*\d+|macbook)\b/i, aliases: ['iphone', 'apple'] },
  { label: 'SpaceX', regex: /\b(spacex|starship|elon\s+musk)\b/i, aliases: ['spacex', 'starship'] },
  { label: 'NASA', regex: /\b(nasa|james\s+webb|jwst|artemis)\b/i, aliases: ['nasa', 'james webb', 'jwst'] },
  { label: 'Call of Duty', regex: /\b(call\s+of\s+duty|warzone|black\s+ops)\b/i, aliases: ['call of duty', 'warzone'] },
  { label: 'Fortnite', regex: /\b(fortnite|epic\s+games)\b/i, aliases: ['fortnite'] },
  { label: 'Minecraft', regex: /\b(minecraft|mojang)\b/i, aliases: ['minecraft'] },
  { label: 'Valorant', regex: /\b(valorant|riot\s+games)\b/i, aliases: ['valorant'] },
  { label: 'Batman', regex: /\b(batman|gotham|dc\s+studios|superman)\b/i, aliases: ['batman', 'superman', 'dc'] },
];

const HIGH_SIGNAL_SHORT_TOKENS = new Set([
  'gta', 'mcu', 'ps5', 'ps6', 'srk', 'gpt', 'llm', 'ai', 'amd', 'arm', 'cpu', 'gpu', 'rtx',
  'ios', 'vr', 'ar', 'xr', 'f1', 'ufc', 'nba', 'nfl', 'wwe', 'ign', 'dlc', 'rpg', 'fps', 'mmo',
  'nasa', 'cern', 'jwst', 'xbox', 'meta', 'sony', 'dune', 'thor', 'loki', 'hulk'
]);

function extractPreferenceEntitiesFromTitle(title = '', sourceName = '') {
  const cleanTitle = String(title || '').trim();
  const entities = [];
  const seen = new Set();

  const addEntity = (label) => {
    const clean = String(label || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2 || clean.length > 42) return;
    const key = clean.toLowerCase();
    if (ENTITY_STOP_WORDS.has(key) || seen.has(key)) return;
    seen.add(key);
    entities.push(clean);
  };

  // 1. Canonical franchise/entity matches (e.g. GTA 6, Spider-Man, OpenAI, PS5)
  for (const pat of KNOWN_ENTITY_PATTERNS) {
    if (pat.regex.test(cleanTitle)) {
      addEntity(pat.label);
    }
  }

  // 2. Alphanumeric franchise + version numbers (e.g. "GTA 6", "Switch 2", "iPhone 17", "RTX 5090", "GPT 5", "Deadpool 3")
  const alphaNumMatches = cleanTitle.match(/\b[A-Za-z][A-Za-z0-9-]{1,14}\s+(?:\d{1,4}|VI|IV|III|II|Pro|Max|Ultra)\b/g) || [];
  for (const m of alphaNumMatches) {
    const trimmed = m.trim();
    const firstWord = trimmed.split(/\s+/)[0].toLowerCase();
    if (!ENTITY_STOP_WORDS.has(firstWord)) {
      addEntity(trimmed);
    }
  }

  // 3. Capitalized multi-word proper-noun phrases (e.g. "Christopher Nolan", "Vice City", "Black Myth Wukong")
  const properMatches = cleanTitle.match(/\b(?:[A-Z][a-zA-Z0-9'-]+(?:\s+[A-Z][a-zA-Z0-9'-]+){1,2})\b/g) || [];
  for (const pm of properMatches) {
    const parts = pm.trim().split(/\s+/);
    if (parts.length >= 2 && parts.every((p) => !ENTITY_STOP_WORDS.has(p.toLowerCase()))) {
      addEntity(pm.trim());
    }
  }

  // 4. High-signal single keywords (preserving short tokens like GTA, MCU, PS5, SRK, RTX, AI)
  // Skip bare single tokens already covered inside a multi-word entity (e.g. skip "gta" if "GTA 6" is present)
  const coveredSubWords = new Set(
    entities.flatMap((e) => e.toLowerCase().split(/\s+/).filter(Boolean))
  );
  const tokens = cleanTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !ENTITY_STOP_WORDS.has(w) && !coveredSubWords.has(w) && (w.length >= 4 || HIGH_SIGNAL_SHORT_TOKENS.has(w)));
  for (const tk of tokens.slice(0, 4)) {
    addEntity(HIGH_SIGNAL_SHORT_TOKENS.has(tk) ? tk.toUpperCase() : tk);
  }

  return entities.slice(0, 8);
}

function expandEntityAliases(entityLabel) {
  const lower = String(entityLabel || '').trim().toLowerCase();
  if (!lower) return [];
  const terms = new Set([lower]);
  for (const pat of KNOWN_ENTITY_PATTERNS) {
    if (pat.label.toLowerCase() === lower || pat.regex.test(lower)) {
      terms.add(pat.label.toLowerCase());
      (pat.aliases || []).forEach((a) => terms.add(a.toLowerCase()));
    }
  }
  return Array.from(terms);
}

function buildHeuristicUserTasteProfile(interactions = []) {
  const topicCounts = {};
  const categoryCounts = {};
  const entityCounts = {}; // lowerKey -> { label, score }
  const keywordCounts = {};
  const now = Date.now();

  interactions.forEach((entry) => {
    if (!entry) return;
    // Strict Hotties 18+ isolation: never let Hotties interactions pollute general news personalization
    if (String(entry.categoryKey || '').toLowerCase() === 'hotties') return;

    const baseWeight =
      entry.action === 'star' ? 9 :
      entry.action === 'like' ? 8 :
      entry.action === 'share' ? 6 : 2;
    const ageDays = entry.ts ? Math.max(0, (now - Number(entry.ts)) / (24 * 60 * 60 * 1000)) : 0;
    const recencyFactor = Math.max(0.45, 1.3 - ageDays * 0.08);
    const weight = baseWeight * recencyFactor;

    const title = String(entry.title || '');
    const body = String(entry.body || '');
    const catKey = entry.categoryKey || detectRigidCategoryKey(title, entry.sourceName || '', '', '');
    if (catKey && catKey !== 'hotties') {
      categoryCounts[catKey] = (categoryCounts[catKey] || 0) + weight;
    }

    const tags = Array.isArray(entry.topicTags) && entry.topicTags.length > 0
      ? entry.topicTags
      : detectStoryTopicTags(title, body, '', catKey);

    tags.forEach((t) => {
      topicCounts[t] = (topicCounts[t] || 0) + weight;
    });

    const explicitEntities = Array.isArray(entry.entities) && entry.entities.length > 0
      ? entry.entities
      : extractPreferenceEntitiesFromTitle(title, entry.sourceName || '');

    explicitEntities.forEach((ent, idx) => {
      const clean = String(ent || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      // Multi-word / canonical entities get stronger weight than generic single words
      const specificityBoost = idx < 2 ? 1.65 : (clean.includes(' ') || /\d/.test(clean) ? 1.45 : 1.0);
      const addVal = weight * specificityBoost;
      if (!entityCounts[key]) {
        entityCounts[key] = { label: clean, score: addVal };
      } else {
        entityCounts[key].score += addVal;
        // Prefer nicely cased label (e.g. "GTA 6" over "gta 6")
        if (/[A-Z]/.test(clean) && !/[A-Z]/.test(entityCounts[key].label)) {
          entityCounts[key].label = clean;
        }
      }
      keywordCounts[key] = (keywordCounts[key] || 0) + addVal;
    });
  });

  const topTopics = Object.entries(topicCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name]) => name);

  const rankedEntities = Object.values(entityCounts)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const preferredEntities = rankedEntities.map((e) => e.label);
  const entityWeights = {};
  rankedEntities.forEach((e) => {
    entityWeights[e.label.toLowerCase()] = Math.round(e.score * 10) / 10;
  });

  const preferredKeywords = Object.entries(keywordCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([kw]) => kw);

  const topLabelsForSummary = preferredEntities.slice(0, 3);
  const personaSummary = topLabelsForSummary.length > 0
    ? `Tailored from your likes: ${topLabelsForSummary.join(', ')}${topTopics.length > 0 ? ` · ${topTopics[0]}` : ''}.`
    : (topTopics.length > 0
        ? `Curated for your interest in ${topTopics.slice(0, 2).join(' & ')}.`
        : 'Like or star any news story to personalize your feed.');

  return {
    topTopics,
    preferredTopics: topTopics,
    preferredEntities,
    entityWeights,
    categoryWeights: categoryCounts,
    preferredKeywords,
    topicWeights: topicCounts,
    personaSummary,
    tasteSummary: personaSummary,
    updatedAt: Date.now(),
  };
}

function scoreNewsItemForUserProfile(item, profile) {
  if (!profile) {
    return { relevanceScore: 0, matchReason: null };
  }
  const hasSignals =
    (profile.preferredEntities && profile.preferredEntities.length > 0) ||
    (profile.preferredKeywords && profile.preferredKeywords.length > 0) ||
    (profile.topTopics && profile.topTopics.length > 0) ||
    (profile.categoryWeights && Object.keys(profile.categoryWeights).length > 0);
  if (!hasSignals) {
    return { relevanceScore: 0, matchReason: null };
  }

  let score = 0;
  let matchedEntityLabel = null;
  let matchedTopic = null;

  const titleLower = String(item.title || '').toLowerCase();
  const hay = `${item.title || ''} ${item.body || ''} ${item.sourceName || ''}`.toLowerCase();

  // 1. Exact liked entity/franchise match (strongest signal: e.g., GTA 6 -> shows GTA 6 news right at the top!)
  const prefEntities = Array.isArray(profile.preferredEntities) ? profile.preferredEntities : [];
  for (let i = 0; i < prefEntities.length; i++) {
    const label = prefEntities[i];
    const w = Number(profile.entityWeights?.[label.toLowerCase()]) || Math.max(4, 14 - i * 1.5);
    const aliases = expandEntityAliases(label);
    let titleHit = false;
    let bodyHit = false;
    for (const term of aliases) {
      if (!term || term.length < 2) continue;
      if (titleLower.includes(term)) {
        titleHit = true;
        break;
      } else if (hay.includes(term)) {
        bodyHit = true;
      }
    }
    if (titleHit) {
      score += Math.min(240, 120 + w * 8);
      if (!matchedEntityLabel) matchedEntityLabel = label;
    } else if (bodyHit) {
      score += Math.min(130, 55 + w * 4);
      if (!matchedEntityLabel) matchedEntityLabel = label;
    }
  }

  // 2. Category affinity (e.g., liking GTA 6 also boosts Gaming news)
  const itemCat = String(item.categoryKey || '').toLowerCase();
  if (itemCat && itemCat !== 'hotties' && profile.categoryWeights?.[itemCat]) {
    score += Math.min(75, Number(profile.categoryWeights[itemCat]) * 4.5);
  }

  // 3. Topic tags affinity
  const itemTags = Array.isArray(item.topicTags) && item.topicTags.length > 0
    ? item.topicTags
    : detectStoryTopicTags(item.title, item.body, '', itemCat);

  for (const tag of itemTags) {
    const w = Number(profile.topicWeights?.[tag]) || (profile.topTopics?.includes(tag) ? 4 : 0);
    if (w > 0) {
      score += Math.min(60, w * 5);
      if (!matchedTopic) matchedTopic = tag;
    }
  }

  // 4. Secondary keyword matches
  const matchedKeywords = [];
  for (const kw of profile.preferredKeywords || []) {
    const lowerKw = String(kw || '').toLowerCase();
    if (lowerKw && (lowerKw.length >= 3 || HIGH_SIGNAL_SHORT_TOKENS.has(lowerKw)) && hay.includes(lowerKw)) {
      score += titleLower.includes(lowerKw) ? 24 : 12;
      if (matchedKeywords.length < 2) matchedKeywords.push(kw);
    }
  }

  let matchReason = item.matchReason || null;
  if (matchedEntityLabel) {
    matchReason = `Because you liked ${matchedEntityLabel}`;
  } else if (!matchReason && matchedTopic && matchedKeywords.length > 0) {
    matchReason = `Matches ${matchedTopic} (${matchedKeywords[0]})`;
  } else if (!matchReason && matchedTopic) {
    matchReason = `Matches your interest in ${matchedTopic}`;
  } else if (!matchReason && matchedKeywords.length > 0) {
    matchReason = `Picked for you: ${matchedKeywords.join(', ')}`;
  }

  return { relevanceScore: Math.round(score), matchReason };
}

// Per-entity short-lived cache for personalized live news queries (e.g., "GTA 6")
const personalizedQueryFeedCache = new Map(); // queryLower -> { ts, items }
const PERSONALIZED_QUERY_CACHE_TTL_MS = 5 * 60 * 1000;

async function fetchPersonalizedLiveNewsForEntities(entityLabels = []) {
  const cleanQueries = [];
  const seenQ = new Set();
  for (const raw of entityLabels) {
    const clean = String(raw || '').replace(/["<>]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2 || clean.length > 42) continue;
    const lower = clean.toLowerCase();
    // Never fetch Hotties/18+ content into general news via personalized queries
    if (/\b(hotties|nsfw|nude|nudity|porn|xxx|onlyfans|adult|erotic|sexy)\b/i.test(lower)) continue;
    if (ENTITY_STOP_WORDS.has(lower) || seenQ.has(lower)) continue;
    seenQ.add(lower);
    cleanQueries.push(clean);
    if (cleanQueries.length >= 3) break;
  }

  if (cleanQueries.length === 0) return [];

  const now = Date.now();
  const collected = [];
  const usedImages = new Set();

  await Promise.allSettled(
    cleanQueries.map(async (entityLabel, qIdx) => {
      const qKey = entityLabel.toLowerCase();
      const cached = personalizedQueryFeedCache.get(qKey);
      if (cached && now - cached.ts < PERSONALIZED_QUERY_CACHE_TTL_MS && Array.isArray(cached.items)) {
        collected.push(...cached.items);
        return;
      }

      try {
        const searchQuery = entityLabel.includes(' ') ? `"${entityLabel}" when:10d` : `${entityLabel} news when:10d`;
        const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(searchQuery)}&hl=en-US&gl=US&ceid=US:en`;
        const res = await fetchTextWithTimeout(rssUrl, 4000);
        if (!res.ok) return;
        const parsed = parseRssOrAtomItems(res.text, `${entityLabel} Desk`, entityLabel, '', {
          baseUrl: rssUrl,
          maxAgeMs: NEWS_MAX_AGE_MS,
        });

        const built = [];
        const seenLocalTitles = new Set();
        const entityAliases = expandEntityAliases(entityLabel);
        for (const item of parsed.slice(0, 12)) {
          if (built.length >= (qIdx === 0 ? 5 : 3)) break;
          if (!item.url || !item.title) continue;
          const hayCheck = `${item.title} ${item.rssSummary || ''}`.toLowerCase();
          if (!entityAliases.some((al) => al.length >= 2 && hayCheck.includes(al))) continue;
          const tSig = item.title.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 56);
          if (seenLocalTitles.has(tSig)) continue;
          seenLocalTitles.add(tSig);

          const categoryKey = detectRigidCategoryKey(item.title, item.sourceName, '', item.url);
          if (categoryKey === 'hotties') continue; // Enforce strict Hotties 18+ isolation
          const topicTags = getRigidTopicTagsForCategoryKey(categoryKey, item.title);
          const bannerImg = getCuratedNewsBannerImage(item.title, topicTags, item.extractedImage, categoryKey, usedImages);
          const comprehensiveBody = buildComprehensiveSummary(
            { ...item, categoryKey, topicTags },
            { bodyParagraphs: [], metaDesc: item.rssSummary || '' }
          );
          const pubMs = item.publishedAt || Date.now();

          built.push({
            id: makeDeterministicNewsId(item.title, item.url),
            title: item.title.slice(0, 118),
            body: comprehensiveBody,
            imageUrl: bannerImg,
            tag: 'news',
            categoryKey,
            topic: topicTags[0] || 'Technology',
            topicTags,
            interestScore: 88,
            points: 110,
            numComments: 32,
            alias: 'Paper Flow AI News',
            authorUsername: 'ai_news_desk',
            isAiNews: true,
            isPersonalizedPick: true,
            matchedPreference: entityLabel,
            matchReason: `Because you liked ${entityLabel}`,
            summarizedByAi: true,
            aiAttribution: 'Summarized by AI',
            linkUrl: item.url,
            linkTitle: `${item.sourceName}: ${item.title}`.slice(0, 98),
            sourceName: item.sourceName,
            groundingSources: [],
            publishedAt: pubMs,
            createdAt: pubMs,
            ts: pubMs,
          });
        }

        if (personalizedQueryFeedCache.size > 60) {
          personalizedQueryFeedCache.clear();
        }
        personalizedQueryFeedCache.set(qKey, { ts: now, items: built });
        collected.push(...built);
      } catch (e) {}
    })
  );

  return collected;
}

app.get('/api/user-news-profile/:userKey', (req, res) => {
  const userKey = String(req.params.userKey || '').trim().toLowerCase();
  const profile = userNewsProfilesDb[userKey] || null;
  res.json({ ok: true, userKey, profile });
});

app.post('/api/user-news-profile/analyze', async (req, res) => {
  try {
    const { userKey, username, interactions } = req.body || {};
    const cleanKey = String(userKey || username || 'guest').trim().toLowerCase();
    const list = Array.isArray(interactions) ? interactions.slice(-60) : [];

    const baseProfile = buildHeuristicUserTasteProfile(list);
    let aiProfile = { ...baseProfile, userKey: cleanKey, interactionCount: list.length };

    const ai = getAiClient();
    if (ai && list.length >= 2) {
      try {
        const historyLines = list
          .filter((it) => String(it?.categoryKey || '').toLowerCase() !== 'hotties')
          .slice(-20)
          .map((it, idx) => `${idx + 1}. [${String(it.action || 'read').toUpperCase()}] "${it.title || ''}" (${it.categoryKey || (it.topicTags || []).join(', ')})`)
          .join('\n');

        if (historyLines) {
          const prompt = `Analyze this user's liking, starring, and reading history across Paper Flow News (Gaming, Hollywood, Bollywood, Marvel, Science, Facts, AI, Tech):
${historyLines}

Return ONLY a valid JSON object with:
- "personaSummary": A concise 1-sentence summary mentioning specific franchises/topics they liked (max 110 chars, e.g. "Tailored from your likes: GTA 6, Spider-Man, and AI breakthroughs.")
- "preferredEntities": Array of 3 to 6 exact specific franchises, games, people, movies, or companies they liked (e.g. ["GTA 6", "Rockstar Games", "Spider-Man", "OpenAI"])
- "preferredKeywords": Array of 5 to 10 lowercase keywords/phrases including short ones like "gta 6", "mcu", "ps5"

Output strictly raw JSON.`;

          let aiRes;
          try {
            aiRes = await ai.models.generateContent({
              model: 'gemini-3.8-flash',
              contents: prompt,
            });
          } catch (err1) {
            aiRes = await ai.models.generateContent({
              model: 'gemini-3-flash-preview',
              contents: prompt,
            });
          }

          const rawJson = String(aiRes?.text || '')
            .replace(/^```json\s*/i, '')
            .replace(/^```\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
          const parsed = JSON.parse(rawJson);
          if (parsed && typeof parsed === 'object') {
            if (parsed.personaSummary) {
              aiProfile.personaSummary = String(parsed.personaSummary).slice(0, 140);
              aiProfile.tasteSummary = aiProfile.personaSummary;
            }
            if (Array.isArray(parsed.preferredEntities) && parsed.preferredEntities.length > 0) {
              const mergedEntities = [];
              const seenE = new Set();
              for (const ent of [...baseProfile.preferredEntities, ...parsed.preferredEntities.map(String)]) {
                const c = ent.trim();
                if (!c || seenE.has(c.toLowerCase())) continue;
                seenE.add(c.toLowerCase());
                mergedEntities.push(c);
              }
              aiProfile.preferredEntities = mergedEntities.slice(0, 12);
            }
            if (Array.isArray(parsed.preferredKeywords) && parsed.preferredKeywords.length > 0) {
              aiProfile.preferredKeywords = Array.from(
                new Set([...baseProfile.preferredKeywords, ...parsed.preferredKeywords.map((k) => String(k).toLowerCase())])
              ).slice(0, 14);
            }
          }
        }
      } catch (aiErr) {
        // Fallback to heuristic profile seamlessly
      }
    }

    userNewsProfilesDb[cleanKey] = aiProfile;
    saveUserNewsProfilesDb();

    res.json({
      ok: true,
      userKey: cleanKey,
      profile: aiProfile,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Could not analyze user news profile' });
  }
});

// ── FLOW SNAPSHOT IMAGE HOSTING FOR NATIVE & WEB SHARE ───────────────────────
const sharedSnapshotsCache = new Map();

app.post('/api/share-snapshot', express.json({ limit: '5mb' }), (req, res) => {
  try {
    const { postId, dataUrl } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
      res.status(400).json({ ok: false, error: 'Invalid PNG dataUrl' });
      return;
    }
    const b64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    const buf = Buffer.from(b64, 'base64');
    const snapId = `${String(postId || 'flow').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}_${Date.now().toString(36)}`;
    sharedSnapshotsCache.set(snapId, { buffer: buf, createdAt: Date.now() });
    if (sharedSnapshotsCache.size > 80) {
      const oldestKey = sharedSnapshotsCache.keys().next().value;
      if (oldestKey) sharedSnapshotsCache.delete(oldestKey);
    }
    const baseUrl = getBaseUrl(req);
    res.json({
      ok: true,
      snapshotId: snapId,
      snapshotUrl: `${baseUrl}/api/share-snapshot/${snapId}.png`,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'Failed to store snapshot' });
  }
});

app.get('/api/share-snapshot/:snapFile', (req, res) => {
  const snapId = String(req.params.snapFile || '').replace(/\.png$/i, '');
  const entry = sharedSnapshotsCache.get(snapId);
  if (!entry || !entry.buffer) {
    res.status(404).send('Snapshot not found');
    return;
  }
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(entry.buffer);
});

const proxiedImageCache = new Map();
app.get('/api/image-proxy', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      res.status(400).send('Invalid image url');
      return;
    }
    const cached = proxiedImageCache.get(rawUrl);
    if (cached && cached.buffer && (Date.now() - cached.createdAt < 3600 * 1000)) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', cached.contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.buffer);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    const upstream = await fetch(rawUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
      }
    });
    clearTimeout(timer);
    if (!upstream.ok) {
      res.status(upstream.status).send('Upstream image error');
      return;
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const arrBuf = await upstream.arrayBuffer();
    const buffer = Buffer.from(arrBuf);
    if (buffer.length > 0 && buffer.length < 8 * 1024 * 1024) {
      proxiedImageCache.set(rawUrl, { buffer, contentType, createdAt: Date.now() });
      if (proxiedImageCache.size > 60) {
        const firstKey = proxiedImageCache.keys().next().value;
        if (firstKey) proxiedImageCache.delete(firstKey);
      }
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buffer);
  } catch (err) {
    res.status(502).send('Failed to proxy image');
  }
});

async function buildPersonalizedNewsResponseItems(stateItems, profile, explicitPrefs = []) {
  const baseList = (stateItems || []).filter((it) =>
    isWithinTenDaysWindow(it.publishedAt || it.createdAt || it.ts)
  );

  // Determine top liked entities/phrases for targeted live fetching (e.g., "GTA 6")
  const queryEntities = [];
  const seenEnt = new Set();
  const addQ = (val) => {
    const clean = String(val || '').trim();
    if (!clean || seenEnt.has(clean.toLowerCase())) return;
    seenEnt.add(clean.toLowerCase());
    queryEntities.push(clean);
  };
  (explicitPrefs || []).forEach(addQ);
  if (profile && Array.isArray(profile.preferredEntities)) {
    profile.preferredEntities.forEach(addQ);
  }

  let effectiveProfile = profile;
  if (!effectiveProfile && queryEntities.length > 0) {
    effectiveProfile = {
      preferredEntities: queryEntities,
      entityWeights: Object.fromEntries(queryEntities.map((q, i) => [q.toLowerCase(), Math.max(8, 16 - i * 3)])),
      preferredKeywords: queryEntities.map((q) => q.toLowerCase()),
      topTopics: [],
      topicWeights: {},
      categoryWeights: {},
    };
  } else if (effectiveProfile && queryEntities.length > 0) {
    effectiveProfile = {
      ...effectiveProfile,
      preferredEntities: queryEntities.slice(0, 12),
    };
  }

  // Dynamically pull fresh live stories matching the user's liked entities (e.g., more GTA 6 news!)
  const targetedLiveItems = queryEntities.length > 0
    ? await fetchPersonalizedLiveNewsForEntities(queryEntities.slice(0, 3))
    : [];

  const mergedById = new Map();
  const seenTitles = new Set();

  // Add targeted personalized picks first so matching stories get their explicit matchReason & fresh content
  for (const it of [...targetedLiveItems, ...baseList]) {
    if (!it || !it.id) continue;
    const tKey = String(it.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 60);
    if (mergedById.has(it.id) || (tKey && seenTitles.has(tKey))) continue;
    if (tKey) seenTitles.add(tKey);

    const cleaned = {
      ...it,
      body: cleanRoboticPrefixes(it.body || ''),
      imageUrl: getCuratedNewsBannerImage(it.title, it.topicTags, it.imageUrl, it.categoryKey),
    };

    if (effectiveProfile) {
      const { relevanceScore, matchReason } = scoreNewsItemForUserProfile(cleaned, effectiveProfile);
      const pickBonus = cleaned.isPersonalizedPick ? 150 : 0;
      mergedById.set(it.id, {
        ...cleaned,
        relevanceScore: relevanceScore + pickBonus,
        matchReason: cleaned.matchReason || matchReason,
      });
    } else {
      mergedById.set(it.id, cleaned);
    }
  }

  const result = Array.from(mergedById.values());
  if (effectiveProfile) {
    result.sort((a, b) => {
      const sDiff = (Number(b.relevanceScore) || 0) - (Number(a.relevanceScore) || 0);
      if (Math.abs(sDiff) >= 1) return sDiff;
      return (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0);
    });
  }
  return result;
}

app.get('/api/ai-tech-news', async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const rawUser = String(req.query.user || '').trim().toLowerCase();
    const cleanUserKey = rawUser.replace(/^user_/, '');
    const explicitPrefs = String(req.query.prefs || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 5);

    const state = await refreshAiTechNews(force);
    const profile =
      (rawUser && userNewsProfilesDb[rawUser]) ||
      (cleanUserKey && userNewsProfilesDb[cleanUserKey]) ||
      null;

    const items = await buildPersonalizedNewsResponseItems(state.items, profile, explicitPrefs);

    res.json({
      ok: true,
      updatedAt: state.lastUpdated,
      lastUpdated: state.lastUpdated,
      refreshMode: 'on-open',
      userProfile: profile || null,
      items,
      groundingSources: state.groundingSources,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to fetch AI Tech News',
      items: (aiTechNewsState.items || []).filter((it) =>
        isWithinTenDaysWindow(it.publishedAt || it.createdAt || it.ts)
      ),
    });
  }
});

app.post('/api/ai-tech-news/refresh', async (req, res) => {
  try {
    const rawUser = String(req.body?.userKey || req.query?.user || '').trim().toLowerCase();
    const cleanUserKey = rawUser.replace(/^user_/, '');
    const explicitPrefs = Array.isArray(req.body?.prefs)
      ? req.body.prefs.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 5)
      : String(req.query.prefs || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 5);

    const state = await refreshAiTechNews(true);
    const profile =
      (rawUser && userNewsProfilesDb[rawUser]) ||
      (cleanUserKey && userNewsProfilesDb[cleanUserKey]) ||
      null;

    const items = await buildPersonalizedNewsResponseItems(state.items, profile, explicitPrefs);

    res.json({
      ok: true,
      lastUpdated: state.lastUpdated,
      refreshMode: 'on-open',
      userProfile: profile || null,
      items,
      groundingSources: state.groundingSources,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to refresh AI Tech News',
      items: (aiTechNewsState.items || []).filter((it) =>
        isWithinTenDaysWindow(it.publishedAt || it.createdAt || it.ts)
      ),
    });
  }
});

// ── DEVELOPER NEWS SOURCES MANAGEMENT (@marvelist) ───────────────────────────
function isAuthorizedDeveloper(req) {
  const username = String(
    req.body?.usernameLower ||
    req.body?.username ||
    req.query?.user ||
    req.query?.username ||
    req.headers['x-developer-user'] ||
    ''
  ).trim().toLowerCase();
  return username === 'marvelist';
}

app.get('/api/developer/news-sources', (req, res) => {
  try {
    const customSources = loadCustomNewsSources();
    res.json({
      ok: true,
      defaultSources: DEFAULT_RELIABLE_RSS_FEEDS,
      customSources,
      totalCount: DEFAULT_RELIABLE_RSS_FEEDS.length + customSources.length,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/developer/news-sources', async (req, res) => {
  try {
    if (!isAuthorizedDeveloper(req)) {
      return res.status(403).json({
        ok: false,
        error: 'Unauthorized: news source addition is restricted exclusively to the developer (@marvelist).',
      });
    }

    const { name, url, categoryKey, defaultTopic } = req.body || {};
    const cleanName = String(name || '').trim();
    const rawUrl = String(url || '').trim();
    const normalizedInputUrl = normalizeSourceInputUrl(rawUrl);
    const cleanCategoryKey = String(categoryKey || '').trim().toLowerCase();
    const cleanDefaultTopic = String(defaultTopic || '').trim();

    if (!cleanName) {
      return res.status(400).json({ ok: false, error: 'Source name is required.' });
    }
    if (!normalizedInputUrl) {
      return res.status(400).json({ ok: false, error: 'A valid HTTP/HTTPS RSS feed or website URL is required.' });
    }

    const validCategoryKeys = ['cinema', 'hollywood', 'bollywood', 'marvel', 'facts', 'science', 'games', 'hotties', 'ai', 'tech'];
    const resolvedCategoryKey = validCategoryKeys.includes(cleanCategoryKey) ? cleanCategoryKey : 'tech';

    // Immediately probe & auto-discover feed URL if a website homepage/section URL was supplied
    let resolvedFeedUrl = normalizedInputUrl;
    let fetchedItems = [];
    let discoveredMode = '';
    let fetchWarning = '';
    try {
      const result = await discoverAndFetchFeed(
        normalizedInputUrl,
        cleanName,
        cleanDefaultTopic,
        resolvedCategoryKey,
        { maxAgeMs: 30 * 24 * 60 * 60 * 1000, isCustomDeveloperSource: true, timeoutMs: 6500 }
      );
      if (result.feedUrl) {
        resolvedFeedUrl = result.feedUrl;
      }
      fetchedItems = Array.isArray(result.items) ? result.items : [];
      discoveredMode = result.mode || '';
      if (fetchedItems.length === 0) {
        fetchWarning = 'Source saved, though it returned 0 recent stories right now. It will continue polling every 15 minutes.';
      }
    } catch (probeErr) {
      fetchWarning = `Source saved, though live probe reported: ${probeErr.message}. Verify the feed URL if stories do not appear.`;
    }

    const currentSources = loadCustomNewsSources();
    const existingIndex = currentSources.findIndex(
      s => s.url.toLowerCase() === resolvedFeedUrl.toLowerCase() || s.url.toLowerCase() === normalizedInputUrl.toLowerCase()
    );

    const newSource = {
      id: existingIndex >= 0 ? currentSources[existingIndex].id : `src_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: cleanName,
      url: resolvedFeedUrl,
      originalUrl: resolvedFeedUrl !== normalizedInputUrl ? normalizedInputUrl : undefined,
      categoryKey: resolvedCategoryKey,
      defaultTopic: cleanDefaultTopic || '',
      addedBy: 'marvelist',
      addedAt: new Date().toISOString(),
    };

    if (existingIndex >= 0) {
      currentSources[existingIndex] = newSource;
    } else {
      currentSources.push(newSource);
    }

    const savedOk = saveCustomNewsSources(currentSources);
    if (!savedOk) {
      return res.status(500).json({ ok: false, error: 'Failed to persist custom news source to disk.' });
    }

    // Immediately convert and merge fetched stories into live aiTechNewsState so they appear right away
    let syncedCount = 0;
    if (fetchedItems.length > 0) {
      const usedSyncImages = new Set();
      const now = Date.now();
      const formattedItems = fetchedItems.slice(0, 10).map((s, idx) => {
        const pubMs = Math.max(s.publishedAt || now - idx * 60000, now - NEWS_MAX_AGE_MS + 3600000);
        const topicTags = getRigidTopicTagsForCategoryKey(resolvedCategoryKey, s.title);
        const comprehensiveBody = buildComprehensiveSummary(
          { ...s, categoryKey: resolvedCategoryKey, topicTags },
          { bodyParagraphs: [], metaDesc: s.rssSummary || '' }
        );
        const bannerImg = getCuratedNewsBannerImage(
          s.title,
          topicTags,
          s.extractedImage || '',
          resolvedCategoryKey,
          usedSyncImages
        );
        return {
          id: makeDeterministicNewsId(s.title, s.url),
          title: s.title.slice(0, 118),
          body: comprehensiveBody,
          imageUrl: bannerImg,
          tag: 'news',
          categoryKey: resolvedCategoryKey,
          topic: topicTags[0] || cleanDefaultTopic || 'News',
          topicTags,
          interestScore: 540 - idx * 5,
          points: 220,
          numComments: 75,
          alias: 'Paper Flow AI News',
          authorUsername: 'ai_news_desk',
          isAiNews: true,
          isCustomDeveloperSource: true,
          summarizedByAi: true,
          aiAttribution: 'Summarized by AI',
          linkUrl: s.url,
          linkTitle: `${cleanName}: ${s.title}`.slice(0, 98),
          sourceName: cleanName,
          groundingSources: [],
          publishedAt: pubMs,
          createdAt: pubMs,
          ts: pubMs,
        };
      });
      mergeIntoAiTechNewsState(formattedItems);
      syncedCount = formattedItems.length;
    }

    // Also schedule a full refresh in background if one isn't already running
    if (!inFlightNewsPromise) {
      refreshAiTechNews(true).catch(err => {
        console.warn('[NewsSources] Background refresh after adding source had an issue:', err.message);
      });
    }

    res.json({
      ok: true,
      message: syncedCount > 0
        ? `Source "${cleanName}" added! Synced ${syncedCount} live stories into ${resolvedCategoryKey}.`
        : `Source "${cleanName}" saved.`,
      warning: fetchWarning || undefined,
      discoveredFeedUrl: resolvedFeedUrl !== normalizedInputUrl ? resolvedFeedUrl : undefined,
      discoveredMode,
      fetchedCount: syncedCount,
      addedSource: newSource,
      customSources: currentSources,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/developer/news-sources/:id', (req, res) => {
  try {
    if (!isAuthorizedDeveloper(req)) {
      return res.status(403).json({
        ok: false,
        error: 'Unauthorized: news source removal is restricted exclusively to the developer (@marvelist).',
      });
    }

    const sourceId = String(req.params.id || '').trim();
    if (!sourceId) {
      return res.status(400).json({ ok: false, error: 'Source ID is required.' });
    }

    const currentSources = loadCustomNewsSources();
    const filtered = currentSources.filter(s => s.id !== sourceId);
    if (filtered.length === currentSources.length) {
      return res.status(404).json({ ok: false, error: 'Custom source not found.' });
    }

    saveCustomNewsSources(filtered);

    res.json({
      ok: true,
      message: 'Source deleted successfully.',
      customSources: filtered,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/developer/news-sources/test', async (req, res) => {
  try {
    if (!isAuthorizedDeveloper(req)) {
      return res.status(403).json({
        ok: false,
        error: 'Unauthorized: developer access required (@marvelist).',
      });
    }

    const { url, name, categoryKey, defaultTopic } = req.body || {};
    const normalizedUrl = normalizeSourceInputUrl(url);
    if (!normalizedUrl) {
      return res.status(400).json({ ok: false, error: 'Please enter a valid HTTP or HTTPS URL.' });
    }

    const result = await discoverAndFetchFeed(
      normalizedUrl,
      name || 'Test Source',
      defaultTopic || '',
      categoryKey || '',
      { maxAgeMs: 30 * 24 * 60 * 60 * 1000, isCustomDeveloperSource: true, timeoutMs: 6500 }
    );

    const parsed = result.items || [];
    res.json({
      ok: true,
      count: parsed.length,
      discoveredFeedUrl: result.feedUrl !== normalizedUrl ? result.feedUrl : undefined,
      mode: result.mode,
      sampleItems: parsed.slice(0, 4).map(item => ({
        title: item.title,
        url: item.url,
        publishedAt: item.publishedAt,
        categoryKey: item.categoryKey,
        hasImage: Boolean(item.extractedImage),
      })),
    });
  } catch (err) {
    res.status(400).json({
      ok: false,
      error: `Could not fetch or parse feed: ${err.message}`,
    });
  }
});

// ── ROBOTS.TXT, SITEMAP.XML & GOOGLE SEARCH INDEXING ENGINE ─────────────────
let cachedSitemapXml = '';
let sitemapLastGenerated = 0;
const SITEMAP_CACHE_TTL = 15 * 60 * 1000; // Cache sitemap for 15 minutes

function escapeXml(unsafe) {
  if (!unsafe) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildDynamicSitemap(baseUrl) {
  const today = new Date().toISOString().split('T')[0];
  const urls = [];

  // 1. Root & Primary Views
  urls.push({
    loc: `${baseUrl}/`,
    lastmod: today,
    changefreq: 'hourly',
    priority: '1.0',
    img: `${baseUrl}/pwa-512x512.png`,
    title: 'Paper Flow — Anonymous & Open Community Board'
  });

  urls.push({
    loc: `${baseUrl}/?view=board`,
    lastmod: today,
    changefreq: 'hourly',
    priority: '0.9'
  });

  urls.push({
    loc: `${baseUrl}/?view=news`,
    lastmod: today,
    changefreq: 'hourly',
    priority: '0.9'
  });

  // 2. Category Board Views
  const categories = [
    { cat: 'confessions', label: 'Confessions & Secrets' },
    { cat: 'stories', label: 'Stories & Experiences' },
    { cat: 'opinions', label: 'Opinions & Perspectives' },
    { cat: 'news', label: 'Tech & AI News' },
    { cat: 'questions', label: 'Community Questions' },
    { cat: 'updates', label: 'Changelog & Updates' }
  ];

  for (const c of categories) {
    urls.push({
      loc: `${baseUrl}/?category=${c.cat}`,
      lastmod: today,
      changefreq: 'daily',
      priority: '0.85'
    });
  }

  // 3. Android APK & Obsidian Sudoku Downloads
  urls.push({
    loc: `${baseUrl}/Paper-Flow.apk`,
    lastmod: today,
    changefreq: 'weekly',
    priority: '0.75'
  });

  urls.push({
    loc: `${baseUrl}/Obsidian-Sudoku.apk`,
    lastmod: today,
    changefreq: 'weekly',
    priority: '0.75'
  });

  // 4. Dynamic Firestore Posts (Cached for 30 minutes to protect Firestore Spark quota)
  try {
    const sitemapDocs = await getCachedSitemapFirestoreDocs();
    if (Array.isArray(sitemapDocs)) {
      for (const doc of sitemapDocs) {
        const docId = (doc.name || '').split('/').pop();
        if (!docId || docId.startsWith('__')) continue;
        const fields = doc.fields || {};
        const author = fields.authorUsername?.stringValue || fields.alias?.stringValue || 'Anonymous';
        const rawBody = (fields.body?.stringValue || '').slice(0, 70).replace(/\s+/g, ' ').trim();
        const imageUrl = fields.imageUrl?.stringValue || fields.photoUrl?.stringValue || null;
        const updateTime = doc.updateTime ? doc.updateTime.split('T')[0] : today;

        urls.push({
          loc: `${baseUrl}/?post=${encodeURIComponent(docId)}`,
          lastmod: updateTime,
          changefreq: 'daily',
          priority: '0.7',
          img: imageUrl,
          title: rawBody || `Flow by ${author}`
        });
      }
    }
  } catch (err) {
    console.error('Error fetching Firestore documents for sitemap:', err);
  }

  // 5. AI-Summarized Tech & AI News Items
  if (aiTechNewsState && Array.isArray(aiTechNewsState.items)) {
    for (const item of aiTechNewsState.items) {
      if (item && item.id) {
        urls.push({
          loc: `${baseUrl}/?post=${encodeURIComponent(item.id)}`,
          lastmod: today,
          changefreq: 'weekly',
          priority: '0.65',
          img: item.imageUrl || null,
          title: item.title || 'AI News'
        });
      }
    }
  }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n';
  xml += '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n';

  for (const u of urls) {
    xml += '  <url>\n';
    xml += `    <loc>${escapeXml(u.loc)}</loc>\n`;
    xml += `    <lastmod>${u.lastmod}</lastmod>\n`;
    xml += `    <changefreq>${u.changefreq}</changefreq>\n`;
    xml += `    <priority>${u.priority}</priority>\n`;
    if (u.img) {
      xml += '    <image:image>\n';
      xml += `      <image:loc>${escapeXml(u.img)}</image:loc>\n`;
      if (u.title) {
        xml += `      <image:title>${escapeXml(u.title)}</image:title>\n`;
      }
      xml += '    </image:image>\n';
    }
    xml += '  </url>\n';
  }

  xml += '</urlset>\n';
  return xml;
}

app.get('/robots.txt', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain').send(
    [
      '# Paper Flow — Robots.txt for Google Search & Web Crawlers',
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      '',
      'User-agent: Googlebot',
      'Allow: /',
      'Allow: /sitemap.xml',
      'Allow: /icon.svg',
      'Allow: /pwa-192x192.png',
      'Allow: /pwa-512x512.png',
      'Allow: /manifest.json',
      '',
      'User-agent: Googlebot-Image',
      'Allow: /',
      '',
      'User-agent: Bingbot',
      'Allow: /',
      '',
      `Sitemap: ${baseUrl}/sitemap.xml`,
    ].join('\n')
  );
});

app.get(['/sitemap.xml', '/sitemap_index.xml', '/sitemap'], async (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('X-Robots-Tag', 'all');

  const now = Date.now();
  if (cachedSitemapXml && now - sitemapLastGenerated < SITEMAP_CACHE_TTL) {
    res.send(cachedSitemapXml);
    return;
  }

  try {
    const freshXml = await buildDynamicSitemap(baseUrl);
    cachedSitemapXml = freshXml;
    sitemapLastGenerated = now;
    res.send(freshXml);
  } catch (err) {
    if (cachedSitemapXml) {
      res.send(cachedSitemapXml);
    } else {
      res.status(500).type('text/plain').send('Error generating sitemap');
    }
  }
});

// Google Search Console Site Verification HTML Route (e.g., /google1234567890abcdef.html)
app.get('/google:code([a-zA-Z0-9_-]+).html', (req, res) => {
  const code = req.params.code;
  res.type('text/html').send(`google-site-verification: google${code}.html`);
});

// Digital Asset Links for Android App Google Search Indexing
app.get('/.well-known/assetlinks.json', (req, res) => {
  const filePath = path.join(__dirname, '.well-known', 'assetlinks.json');
  if (fs.existsSync(filePath)) {
    res.type('application/json').sendFile(filePath);
  } else {
    res.status(404).send('Not found');
  }
});

// Security.txt for Web Crawlers & Security Audits
app.get('/.well-known/security.txt', (req, res) => {
  const filePath = path.join(__dirname, '.well-known', 'security.txt');
  if (fs.existsSync(filePath)) {
    res.type('text/plain').sendFile(filePath);
  } else {
    res.status(404).send('Not found');
  }
});

function serveApkFile(req, res) {
  const rootApk = path.join(__dirname, 'Paper-Flow.apk');
  const publicApk = path.join(__dirname, 'public', 'Paper-Flow.apk');
  const targetApk = fs.existsSync(rootApk) ? rootApk : publicApk;

  if (!fs.existsSync(targetApk)) {
    res.status(404).type('text/plain').send('APK not found');
    return;
  }

  res.sendFile(targetApk, {
    acceptRanges: true,
    etag: true,
    lastModified: true,
    headers: {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="Paper-Flow.apk"',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

app.get('/Paper-Flow.apk', serveApkFile);
app.get('/public/Paper-Flow.apk', serveApkFile);
app.get('/download/Paper-Flow.apk', serveApkFile);
app.get('/api/download-apk', serveApkFile);

function serveSudokuApkFile(req, res) {
  const rootApk = path.join(__dirname, 'Obsidian-Sudoku.apk');
  const publicApk = path.join(__dirname, 'public', 'Obsidian-Sudoku.apk');
  const downloadApk = path.join(__dirname, 'download', 'Obsidian-Sudoku.apk');
  const targetApk = fs.existsSync(rootApk) ? rootApk : (fs.existsSync(downloadApk) ? downloadApk : publicApk);

  if (!fs.existsSync(targetApk)) {
    res.redirect(302, 'https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/Obsidian-Sudoku.apk');
    return;
  }

  res.sendFile(targetApk, {
    acceptRanges: true,
    etag: true,
    lastModified: true,
    headers: {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="Obsidian-Sudoku.apk"',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

app.get('/Obsidian-Sudoku.apk', serveSudokuApkFile);
app.get('/public/Obsidian-Sudoku.apk', serveSudokuApkFile);
app.get('/download/Obsidian-Sudoku.apk', serveSudokuApkFile);
app.get('/download/obsidian-sudoku-debug.apk', serveSudokuApkFile);
app.get('/api/download-sudoku-apk', serveSudokuApkFile);

app.get('/api/sudoku-info', (req, res) => {
  res.json({
    appName: 'Obsidian Sudoku',
    versionName: '1.0.0',
    buildNumber: 8,
    tag: 'Updated',
    updatedAt: '2026-11-04T07:05:45Z',
    fileSize: 24238267,
    apkUrl: '/Obsidian-Sudoku.apk?v=1.0.0-b8',
    githubFallbackUrl: 'https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/Obsidian-Sudoku.apk',
    directBuildUrl: 'https://github.com/ArnavSri21/SudokuClash/releases/download/debug-build-8-3a5adcd/Obsidian-Sudoku.apk',
    releaseNotes: 'Updated Obsidian Sudoku build with sleek animations, high-contrast grid lines, instant note-taking, and performance improvements.'
  });
});

app.get('/api/app-version', (req, res) => {
  res.json({
    latestVersionCode: 6,
    latestVersionName: '1.0.7',
    tag: 'Updated',
    apkUrl: '/Paper-Flow.apk?v=1.0.7',
    liveApkUrl: 'https://ais-pre-eotzocrlczliqnkorx2spj-296724490539.asia-east1.run.app/Paper-Flow.apk?v=1.0.7',
    title: 'Paper Flow v1.0.7 (Updated)',
    releaseNotes: 'Refined mobile UI & navigation, sign-in required to post/create channels, collapsible nested threads & @mentions, interactive polls, multi-photo carousels, rich link previews, Activity inbox, and trending channel ranking.'
  });
});

// ── WEB PUSH & CONSTANT BACKGROUND NOTIFICATIONS ENGINE ────────────────────────
const VAPID_PUBLIC_KEY = 'BGFFQRyPCHVbwWABejyqdpiOovIMThEHa4D10b6fkxFULQFxwZcE_ko98W7jLlC0-au1hLtRS9R6Yw5XZps1eSA';
const VAPID_PRIVATE_KEY = 'lasHOuS2mq23bYgw87rfMFbaYxK3ftRKza86tC5EUQE';

webpush.setVapidDetails(
  'mailto:arnavsri210@gmail.com',
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY
);

const PUSH_SUBS_FILE = path.join(__dirname, 'push_subscriptions.json');
let pushSubscriptions = [];

function loadPushSubscriptions() {
  try {
    if (fs.existsSync(PUSH_SUBS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf-8'));
      if (Array.isArray(data)) return data;
    }
  } catch (e) {}
  return [];
}

function savePushSubscriptions() {
  scheduleJsonWrite(PUSH_SUBS_FILE, () => pushSubscriptions, 300);
}

pushSubscriptions = loadPushSubscriptions();

app.get('/api/push-vapid-public-key', (req, res) => {
  res.json({ ok: true, publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push-subscribe', (req, res) => {
  const { subscription, usernameLower } = req.body || {};
  if (!subscription || !subscription.endpoint) {
    res.status(400).json({ ok: false, error: 'Invalid subscription' });
    return;
  }
  const endpoint = subscription.endpoint;
  const existingIdx = pushSubscriptions.findIndex(s => s.subscription?.endpoint === endpoint);
  const entry = {
    subscription,
    usernameLower: usernameLower ? String(usernameLower).trim().toLowerCase() : 'guest',
    updatedAt: Date.now()
  };
  if (existingIdx >= 0) {
    pushSubscriptions[existingIdx] = entry;
  } else {
    pushSubscriptions.push(entry);
  }
  savePushSubscriptions();
  res.json({ ok: true, count: pushSubscriptions.length });
});

app.post('/api/push-unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  if (endpoint) {
    pushSubscriptions = pushSubscriptions.filter(s => s.subscription?.endpoint !== endpoint);
    savePushSubscriptions();
  }
  res.json({ ok: true });
});

async function sendPushToSubscribers(payload, filterFn) {
  const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const targets = filterFn ? pushSubscriptions.filter(filterFn) : pushSubscriptions;
  const deadEndpoints = new Set();

  await Promise.allSettled(
    targets.map(async (entry) => {
      try {
        await webpush.sendNotification(entry.subscription, payloadStr, {
          TTL: 60 * 60 * 24, // 24 hours
          urgency: 'high'
        });
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          deadEndpoints.add(entry.subscription.endpoint);
        }
      }
    })
  );

  if (deadEndpoints.size > 0) {
    pushSubscriptions = pushSubscriptions.filter(s => !deadEndpoints.has(s.subscription?.endpoint));
    savePushSubscriptions();
  }
}

// Recent background notification queue for Service Workers and Android native background polling
let recentBackgroundNotifications = [];
function recordBackgroundNotification(notif) {
  if (!notif || !notif.id) return;
  if (recentBackgroundNotifications.some(n => n.id === notif.id)) return;
  recentBackgroundNotifications.unshift({
    ...notif,
    timestamp: notif.timestamp || Date.now()
  });
  if (recentBackgroundNotifications.length > 120) {
    recentBackgroundNotifications = recentBackgroundNotifications.slice(0, 120);
  }
}

// Endpoint to broadcast a developer flow alert to all subscribers
app.post('/api/push-notify-developer-flow', async (req, res) => {
  const { postId, title, body, author } = req.body || {};
  const notifPayload = {
    id: `dev_${postId || Date.now()}`,
    title: `⚡ Developer Update: ${title || 'New Developer Flow'}`,
    body: (body || 'The developer shared a new update on Paper Flow. Tap to read and reply.').slice(0, 140),
    postId: postId || '',
    targetUser: '*',
    url: `/?post=${encodeURIComponent(postId || '')}`,
    tag: `dev_${postId || Date.now()}`,
    timestamp: Date.now()
  };
  recordBackgroundNotification(notifPayload);
  sendPushToSubscribers(notifPayload).catch(() => {});
  res.json({ ok: true, sentTo: pushSubscriptions.length });
});

// Endpoint to notify post author when someone replies
app.post('/api/push-notify-reply', async (req, res) => {
  const { postId, targetUsername, flowTitle, replier, text } = req.body || {};
  if (!targetUsername) {
    res.json({ ok: false, error: 'targetUsername required' });
    return;
  }
  const cleanTarget = String(targetUsername).trim().toLowerCase();
  const notifPayload = {
    id: `reply_${postId}_${Date.now()}`,
    title: `@${replier || 'Someone'} replied to "${(flowTitle || 'your flow').slice(0, 36)}"`,
    body: (text || 'New reply on your flow').slice(0, 140),
    postId: postId || '',
    targetUser: cleanTarget,
    url: `/?post=${encodeURIComponent(postId || '')}`,
    tag: `reply_${postId}_${Date.now()}`,
    timestamp: Date.now()
  };
  recordBackgroundNotification(notifPayload);
  sendPushToSubscribers(notifPayload, (entry) => entry.usernameLower === cleanTarget).catch(() => {});
  res.json({ ok: true });
});

// Cache of latest developer flows, public board flows & background events (quota-safe)
let cachedDeveloperFlows = [];
let cachedPublicBoardPosts = [];
let seenFirestoreDocIds = new Set();
let hasBootstrappedFirestoreWatch = false;
let isCheckingFirestoreEvents = false;
let firestoreQuotaBackoffUntil = 0;
let firestoreBackoffDurationMs = 60 * 60 * 1000; // Start at 1 hour on 429/RESOURCE_EXHAUSTED
let sitemapFirestoreCache = { ts: 0, docs: [] };
const seoPostCache = new Map(); // postId -> { ts, author, bodyText, imageUrl, category }

function triggerFirestoreQuotaBackoff(status, errText = '') {
  const lower = String(errText || '').toLowerCase();
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    firestoreQuotaBackoffUntil = Date.now() + firestoreBackoffDurationMs;
    firestoreBackoffDurationMs = Math.min(firestoreBackoffDurationMs * 2, 6 * 60 * 60 * 1000);
    return true;
  }
  return false;
}

async function getCachedSitemapFirestoreDocs() {
  const now = Date.now();
  if (sitemapFirestoreCache.docs.length > 0 && now - sitemapFirestoreCache.ts < 30 * 60 * 1000) {
    return sitemapFirestoreCache.docs;
  }
  if (now < firestoreQuotaBackoffUntil) {
    return sitemapFirestoreCache.docs;
  }
  try {
    const fsRes = await fetch(
      'https://firestore.googleapis.com/v1/projects/memo-board-4d45b/databases/(default)/documents:runQuery',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'posts' }],
            orderBy: [{ field: { fieldPath: 'ts' }, direction: 'DESCENDING' }],
            limit: 60
          }
        })
      }
    );
    if (!fsRes.ok) {
      const errText = await fsRes.text().catch(() => '');
      triggerFirestoreQuotaBackoff(fsRes.status, errText);
      return sitemapFirestoreCache.docs;
    }
    const rows = await fsRes.json();
    const docs = Array.isArray(rows) ? rows.map(r => r && r.document).filter(Boolean) : [];
    sitemapFirestoreCache = { ts: now, docs };
    return docs;
  } catch (e) {
    return sitemapFirestoreCache.docs;
  }
}

async function checkFirestoreForBackgroundNotifications() {
  if (isCheckingFirestoreEvents) return;
  if (Date.now() < firestoreQuotaBackoffUntil) return;
  isCheckingFirestoreEvents = true;
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/memo-board-4d45b/databases/(default)/documents:runQuery';
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'posts' }],
          orderBy: [{ field: { fieldPath: 'ts' }, direction: 'DESCENDING' }],
          limit: 30
        }
      })
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      triggerFirestoreQuotaBackoff(resp.status, errText);
      return;
    }
    firestoreBackoffDurationMs = 60 * 60 * 1000;
    const rows = await resp.json();
    const docs = Array.isArray(rows) ? rows.map(r => r && r.document).filter(Boolean) : [];
    if (docs.length === 0) return;

    const devFlows = [];
    const publicPosts = [];
    const postAuthorsById = {};

    // First pass: map post authors, public board cache, and developer flows
    docs.forEach((docItem) => {
      const fields = docItem.fields || {};
      const id = docItem.name ? docItem.name.split('/').pop() : '';
      if (!id) return;

      const authorUsername = (fields.authorUsername?.stringValue || '').trim();
      const alias = (fields.alias?.stringValue || '').trim();
      const docType = fields.docType?.stringValue || '';
      if (!id.startsWith('__') && docType !== 'ai_news') {
        postAuthorsById[id] = {
          authorUsername: authorUsername.toLowerCase(),
          title: fields.title?.stringValue || 'your flow'
        };
        const createdAtNum = Number(fields.createdAt?.integerValue || fields.updatedAt?.integerValue || 0);
        const ts = createdAtNum || (fields.ts?.timestampValue ? new Date(fields.ts.timestampValue).getTime() : Date.now());
        publicPosts.push({
          id,
          title: fields.title?.stringValue || null,
          body: fields.body?.stringValue || '',
          hasEmptyBody: Boolean(fields.hasEmptyBody?.booleanValue),
          tag: fields.tag?.stringValue || 'other',
          customCategory: fields.customCategory?.stringValue || null,
          alias: alias || 'Anonymous',
          authorUsername: authorUsername || null,
          authorAvatar: fields.authorAvatar?.stringValue || '',
          authorBio: fields.authorBio?.stringValue || '',
          ownerToken: fields.ownerToken?.stringValue || '',
          imageUrl: fields.imageUrl?.stringValue || fields.photoUrl?.stringValue || null,
          linkUrl: fields.linkUrl?.stringValue || null,
          linkTitle: fields.linkTitle?.stringValue || null,
          docType: docType || 'post',
          isAiNews: false,
          ts,
          createdAt: createdAtNum || ts
        });
      }
    });

    docs.forEach((docItem) => {
      const fields = docItem.fields || {};
      const id = docItem.name ? docItem.name.split('/').pop() : '';
      if (!id) return;

      const docType = fields.docType?.stringValue || '';
      const authorUsername = (fields.authorUsername?.stringValue || '').trim();
      const alias = (fields.alias?.stringValue || '').trim();
      const title = fields.title?.stringValue || null;
      const body = fields.body?.stringValue || '';
      const createdAtNum = Number(fields.createdAt?.integerValue || fields.updatedAt?.integerValue || 0);
      const ts = createdAtNum || (fields.ts?.timestampValue ? new Date(fields.ts.timestampValue).getTime() : Date.now());

      const isDevFlow = !id.startsWith('__') && (authorUsername.toLowerCase() === 'marvelist' || alias.toLowerCase() === 'marvelist');
      if (isDevFlow) {
        devFlows.push({ id, title, body, authorUsername, alias, ts });
      }

      if (!seenFirestoreDocIds.has(id)) {
        seenFirestoreDocIds.add(id);

        if (!hasBootstrappedFirestoreWatch) {
          // On initial boot, still seed the latest developer flow into recentBackgroundNotifications so polling clients can see it
          if (isDevFlow) {
            recordBackgroundNotification({
              id: `dev_${id}`,
              title: `⚡ Developer Update: ${title || 'New Flow from @Marvelist'}`,
              body: (body || 'The developer shared a new update on Paper Flow. Tap to read.').slice(0, 140),
              postId: id,
              targetUser: '*',
              url: `/?post=${encodeURIComponent(id)}`,
              tag: `dev_${id}`,
              timestamp: ts
            });
          }
          return;
        }

        // 1. New Developer Flow -> Notify Everyone
        if (isDevFlow) {
          const notifPayload = {
            id: `dev_${id}`,
            title: `⚡ Developer Update: ${title || 'New Flow from @Marvelist'}`,
            body: (body || 'The developer shared a new update on Paper Flow. Tap to read.').slice(0, 140),
            postId: id,
            targetUser: '*',
            url: `/?post=${encodeURIComponent(id)}`,
            tag: `dev_${id}`,
            timestamp: ts
          };
          recordBackgroundNotification(notifPayload);
          sendPushToSubscribers(notifPayload).catch(() => {});
        }

        // 2. New Comment / Reply -> Notify Post Author even if app is closed
        if (id.startsWith('__comment__') || docType === 'comment') {
          const postId = fields.postId?.stringValue || '';
          const commentAuthor = fields.author?.stringValue || alias || 'Someone';
          const commentAuthorLower = (fields.authorUsername?.stringValue || '').toLowerCase();
          const parentInfo = postAuthorsById[postId];
          if (parentInfo && parentInfo.authorUsername && parentInfo.authorUsername !== commentAuthorLower) {
            const notifPayload = {
              id: `comment_${id}`,
              title: `@${commentAuthor} replied to "${(parentInfo.title || 'your flow').slice(0, 36)}"`,
              body: (body || 'New reply on your flow').slice(0, 140),
              postId,
              targetUser: parentInfo.authorUsername,
              url: `/?post=${encodeURIComponent(postId)}`,
              tag: `comment_${id}`,
              timestamp: ts
            };
            recordBackgroundNotification(notifPayload);
            sendPushToSubscribers(notifPayload, (entry) => entry.usernameLower === parentInfo.authorUsername).catch(() => {});
          }
        }

        // 3. New Encrypted Paper Message or Message Request -> Notify Recipient even if app is closed
        if (id.startsWith('__pm__') || docType === 'paper_msg' || id.startsWith('__msgreq__') || docType === 'msg_request') {
          const fromUser = (fields.fromUser?.stringValue || '').toLowerCase();
          const fromDisplay = fields.fromDisplay?.stringValue || fromUser || 'Someone';
          const toUser = (fields.toUser?.stringValue || '').toLowerCase();
          const isReq = id.startsWith('__msgreq__') || docType === 'msg_request';
          if (toUser && fromUser && toUser !== fromUser) {
            const notifPayload = {
              id: `pm_${id}`,
              title: isReq ? `📩 Message Request from @${fromDisplay}` : `💬 New Paper Message from @${fromDisplay}`,
              body: isReq
                ? `@${fromDisplay} sent you an encrypted message request on Paper Flow.`
                : `@${fromDisplay} sent you an end-to-end encrypted message. Tap to open.`,
              postId: `pm:${fromUser}`,
              targetUser: toUser,
              url: `/?view=messages`,
              tag: `pm_${id}`,
              timestamp: ts
            };
            recordBackgroundNotification(notifPayload);
            sendPushToSubscribers(notifPayload, (entry) => entry.usernameLower === toUser).catch(() => {});
          }
        }
      }
    });

    hasBootstrappedFirestoreWatch = true;
    devFlows.sort((a, b) => b.ts - a.ts);
    cachedDeveloperFlows = devFlows;
    if (publicPosts.length > 0) {
      publicPosts.sort((a, b) => b.ts - a.ts);
      cachedPublicBoardPosts = publicPosts;
    }
  } catch (e) {
    // Graceful error ignore
  } finally {
    isCheckingFirestoreEvents = false;
  }
}

// Background poll Firestore every 10 minutes (quota-safe: ~4,320 reads/day instead of 345k/day)
setTimeout(() => {
  checkFirestoreForBackgroundNotifications().catch(() => {});
}, 5000);
setInterval(() => {
  checkFirestoreForBackgroundNotifications().catch(() => {});
}, 10 * 60 * 1000);

app.get('/api/board-cache', (req, res) => {
  res.json({
    ok: true,
    items: cachedPublicBoardPosts
  });
});

app.get('/api/developer-flows/latest', (req, res) => {
  res.json({
    ok: true,
    items: cachedDeveloperFlows
  });
});

app.get('/api/background-notifications', (req, res) => {
  const user = String(req.query.user || '').trim().toLowerCase();
  const since = Number(req.query.since || 0);
  const matching = recentBackgroundNotifications.filter((n) => {
    if (since > 0 && (n.timestamp || 0) <= since) return false;
    if (n.targetUser === '*') return true;
    if (user && n.targetUser === user) return true;
    return false;
  });
  res.json({
    ok: true,
    serverTime: Date.now(),
    notifications: matching.slice(0, 20),
    latestDeveloperFlow: cachedDeveloperFlows[0] || null
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC FOLLOWABLE CHANNELS (INSTAGRAM × REDDIT HYBRID) — ZERO FIREBASE LOAD
// ══════════════════════════════════════════════════════════════════════════════
const PUBLIC_CHANNELS_DB_PATH = path.join(__dirname, 'public_channels_db.json');

const DEFAULT_PUBLIC_CHANNELS = [
  {
    slug: 'gaming',
    name: 'Gaming & GTA Vault',
    tagline: 'GTA 6, consoles, PC builds, leaks & honest reviews',
    description: 'A public community channel for gamers tracking GTA 6, PlayStation, Xbox, Nintendo, indie gems, and live gameplay discussions.',
    icon: '🎮',
    accent: '#ea580c',
    coverGradient: 'linear-gradient(135deg, #431407 0%, #9a3412 52%, #ea580c 100%)',
    coverImage: '',
    category: 'games',
    linkedNewsSectors: ['games'],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 148,
    followers: [],
    rules: [
      'Tag major story spoilers clearly in your headline.',
      'Share clips, screenshots, and honest first-hand impressions.',
      'Keep platform debates respectful and fun.'
    ],
    createdAt: 1730000000000
  },
  {
    slug: 'cinema',
    name: 'Cinema & Marvel Club',
    tagline: 'Hollywood, Bollywood, MCU theories & box office takes',
    description: 'Trailers, weekend box office breakdowns, Marvel Phase theories, Bollywood premieres, and frame-by-frame cinematography.',
    icon: '🎬',
    accent: '#dc2626',
    coverGradient: 'linear-gradient(135deg, #2a0a0a 0%, #7f1d1d 55%, #dc2626 100%)',
    coverImage: '',
    category: 'cinema',
    linkedNewsSectors: ['hollywood', 'bollywood', 'marvel'],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 214,
    followers: [],
    rules: [
      'Mark opening-week spoilers in the title.',
      'Credit photographers, editors, and original studios.',
      'Critique the film, never attack fellow viewers.'
    ],
    createdAt: 1730000100000
  },
  {
    slug: 'ai-builders',
    name: 'AI & Tech Builders',
    tagline: 'LLMs, coding agents, hardware drops & ship logs',
    description: 'Open-source releases, silicon benchmarks, developer workflows, and candid discussions on where AI and software are heading next.',
    icon: '⚡',
    accent: '#2563eb',
    coverGradient: 'linear-gradient(135deg, #0f172a 0%, #1e3a8a 55%, #2563eb 100%)',
    coverImage: '',
    category: 'ai',
    linkedNewsSectors: ['ai', 'tech'],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 186,
    followers: [],
    rules: [
      'Share real demos, benchmarks, or reproducible insights.',
      'No spammy affiliate links or unverified hype.',
      'Help newcomers debug and learn openly.'
    ],
    createdAt: 1730000200000
  },
  {
    slug: 'confessions',
    name: 'Midnight Confessions',
    tagline: 'Unfiltered thoughts, real stories & late-night advice',
    description: 'Paper Flow’s signature open channel for honest confessions, life dilemmas, and supportive community replies.',
    icon: '🕯️',
    accent: '#7c3aed',
    coverGradient: 'linear-gradient(135deg, #1e1033 0%, #4c1d95 55%, #7c3aed 100%)',
    coverImage: '',
    category: 'confession',
    linkedNewsSectors: [],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 263,
    followers: [],
    rules: [
      'Lead with empathy — real people are behind every handle.',
      'Never post real names, phone numbers, or private addresses.',
      'Zero harassment, doxxing, or malice.'
    ],
    createdAt: 1730000300000
  },
  {
    slug: 'science-facts',
    name: 'Science & Weird Facts',
    tagline: 'Space discoveries, physics, history & strange truths',
    description: 'From James Webb deep-field images to forgotten historical mysteries and everyday science explained clearly.',
    icon: '🔭',
    accent: '#0d9488',
    coverGradient: 'linear-gradient(135deg, #042f2e 0%, #115e59 55%, #0d9488 100%)',
    coverImage: '',
    category: 'science',
    linkedNewsSectors: ['science', 'facts'],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 132,
    followers: [],
    rules: [
      'Include a source or context when sharing surprising facts.',
      'Curious questions are always welcome.',
      'Separate peer-reviewed science from speculation.'
    ],
    createdAt: 1730000400000
  },
  {
    slug: 'paperflow-official',
    name: 'Paper Flow Official',
    tagline: 'Product drops, changelogs & community feedback',
    description: 'Follow the official broadcast channel for Paper Flow releases, Android APK drops, and feature polls from @Marvelist.',
    icon: '✦',
    accent: '#c84b2f',
    coverGradient: 'linear-gradient(135deg, #27120c 0%, #7c2d12 55%, #c84b2f 100%)',
    coverImage: '',
    category: 'updates',
    linkedNewsSectors: [],
    creatorUsername: 'marvelist',
    verified: true,
    seedFollowerBase: 310,
    followers: [],
    rules: [
      'Drop bug reports and feature wishes in the replies.',
      'Check pinned flows for the latest Android APK build.'
    ],
    createdAt: 1730000500000
  }
];

function createDefaultChannelsDb() {
  return {
    channels: DEFAULT_PUBLIC_CHANNELS.map((c) => ({ ...c, followers: [...(c.followers || [])], rules: [...(c.rules || [])] })),
    userFollows: {},       // followerKey -> [targetUsernameLower, ...]
    postVotes: {},         // postId -> { up: [actorKey], down: [actorKey] }
    postChannels: {},      // postId -> channelSlug
    channelPosts: [],      // mirrored user posts published to channels (survives Firestore quota limits)
    postPolls: {},         // postId -> { question, options: [{ id, text, votes: [actorKey] }], expiresAt }
    postGalleries: {},     // postId -> [imageUrl, ...] (up to 4 photos)
    postLinkPreviews: {},  // postId -> { url, title, description, image, siteName, domain }
    activities: []         // [{ id, type, targetUser, actor, actorUsername, channelSlug, postId, text, createdAt, read }]
  };
}

function loadPublicChannelsDb() {
  try {
    if (fs.existsSync(PUBLIC_CHANNELS_DB_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(PUBLIC_CHANNELS_DB_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const db = createDefaultChannelsDb();
        const existingMap = new Map();
        (Array.isArray(parsed.channels) ? parsed.channels : []).forEach((ch) => {
          if (ch && ch.slug) existingMap.set(String(ch.slug).toLowerCase(), ch);
        });
        for (const def of DEFAULT_PUBLIC_CHANNELS) {
          if (!existingMap.has(def.slug)) {
            existingMap.set(def.slug, { ...def, followers: [], rules: [...def.rules] });
          }
        }
        db.channels = Array.from(existingMap.values());
        db.userFollows = (parsed.userFollows && typeof parsed.userFollows === 'object') ? parsed.userFollows : {};
        db.postVotes = (parsed.postVotes && typeof parsed.postVotes === 'object') ? parsed.postVotes : {};
        db.postChannels = (parsed.postChannels && typeof parsed.postChannels === 'object') ? parsed.postChannels : {};
        db.channelPosts = Array.isArray(parsed.channelPosts) ? parsed.channelPosts.slice(0, 200) : [];
        db.postPolls = (parsed.postPolls && typeof parsed.postPolls === 'object') ? parsed.postPolls : {};
        db.postGalleries = (parsed.postGalleries && typeof parsed.postGalleries === 'object') ? parsed.postGalleries : {};
        db.postLinkPreviews = (parsed.postLinkPreviews && typeof parsed.postLinkPreviews === 'object') ? parsed.postLinkPreviews : {};
        db.activities = Array.isArray(parsed.activities) ? parsed.activities.slice(0, 500) : [];
        return db;
      }
    }
  } catch (e) {}
  return createDefaultChannelsDb();
}

let publicChannelsDb = loadPublicChannelsDb();

function savePublicChannelsDb() {
  scheduleJsonWrite(PUBLIC_CHANNELS_DB_PATH, () => publicChannelsDb, 250);
}

function normalizeChannelSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^c\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
}

function normalizeSocialActorKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]/g, '')
    .slice(0, 64);
}

function isValidAuthenticatedUsername(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/^@/, '');
  if (!clean || clean.length < 2 || clean.length > 32) return false;
  if (['anonymous', 'community', 'guest', 'anon', 'null', 'undefined'].includes(clean)) return false;
  return /^[a-z0-9_.-]+$/.test(clean);
}

function normalizePollPayload(rawPoll, actorKey) {
  if (!rawPoll || !Array.isArray(rawPoll.options)) return null;
  const options = rawPoll.options
    .map((o, idx) => {
      const text = String(typeof o === 'string' ? o : (o?.text || '')).trim().slice(0, 80);
      if (!text) return null;
      const votes = Array.isArray(o?.votes) ? Array.from(new Set(o.votes.map(normalizeSocialActorKey).filter(Boolean))).slice(0, 500) : [];
      return { id: String(o?.id || `opt_${idx}`).slice(0, 24), text, votes };
    })
    .filter(Boolean)
    .slice(0, 4);
  if (options.length < 2) return null;
  const question = String(rawPoll.question || '').trim().slice(0, 140);
  const expiresAt = rawPoll.expiresAt ? Number(rawPoll.expiresAt) : null;
  const totalVotes = options.reduce((acc, o) => acc + o.votes.length, 0);
  const votedOpt = actorKey ? options.find((o) => o.votes.includes(actorKey)) : null;
  return {
    question,
    expiresAt: (expiresAt && Number.isFinite(expiresAt)) ? expiresAt : null,
    totalVotes,
    userVoteOptionId: votedOpt ? votedOpt.id : null,
    options: options.map((o) => ({
      id: o.id,
      text: o.text,
      count: o.votes.length,
      pct: totalVotes > 0 ? Math.round((o.votes.length / totalVotes) * 100) : 0,
      votedByMe: Boolean(actorKey && o.votes.includes(actorKey))
    }))
  };
}

function recordSocialActivity({ type, targetUser, actor, actorUsername, channelSlug, postId, text }) {
  const target = String(targetUser || '').trim().toLowerCase().replace(/^@/, '');
  const cleanActorUser = String(actorUsername || '').trim().toLowerCase().replace(/^@/, '');
  if (!target || target.length < 2 || ['anonymous', 'community', 'guest'].includes(target)) return null;
  if (cleanActorUser && cleanActorUser === target) return null;
  if (!Array.isArray(publicChannelsDb.activities)) publicChannelsDb.activities = [];
  const act = {
    id: `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    type: String(type || 'reply').slice(0, 24),
    targetUser: target,
    actor: String(actor || cleanActorUser || 'Someone').slice(0, 32),
    actorUsername: cleanActorUser.slice(0, 32),
    channelSlug: channelSlug ? normalizeChannelSlug(channelSlug) : '',
    postId: postId ? String(postId).slice(0, 128) : '',
    text: String(text || '').slice(0, 180),
    createdAt: Date.now(),
    read: false
  };
  // Dedupe rapid duplicate follow/upvote activities within 10 min
  if (act.type === 'follow_user' || act.type === 'follow_channel' || act.type === 'upvote') {
    const recentDup = publicChannelsDb.activities.find(
      (a) => a && a.type === act.type && a.targetUser === act.targetUser && a.actorUsername === act.actorUsername && a.postId === act.postId && a.channelSlug === act.channelSlug && (Date.now() - Number(a.createdAt || 0)) < 10 * 60 * 1000
    );
    if (recentDup) return recentDup;
  }
  publicChannelsDb.activities.unshift(act);
  if (publicChannelsDb.activities.length > 500) {
    publicChannelsDb.activities = publicChannelsDb.activities.slice(0, 500);
  }
  return act;
}

function buildChannelsResponsePayload(actorKey) {
  const cleanActor = normalizeSocialActorKey(actorKey);
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const postStatsByChannel = {};
  (publicChannelsDb.channelPosts || []).forEach((cp) => {
    if (!cp || !cp.channelSlug) return;
    const s = normalizeChannelSlug(cp.channelSlug);
    if (!postStatsByChannel[s]) postStatsByChannel[s] = { count: 0, recent: 0, votes: 0 };
    postStatsByChannel[s].count += 1;
    if (Number(cp.ts || cp.createdAt || 0) >= sevenDaysAgo) postStatsByChannel[s].recent += 1;
    const vr = publicChannelsDb.postVotes?.[cp.id];
    if (vr) {
      const up = Array.isArray(vr.up) ? vr.up.length : 0;
      const dn = Array.isArray(vr.down) ? vr.down.length : 0;
      postStatsByChannel[s].votes += Math.max(0, up - dn);
    }
  });

  const channels = (publicChannelsDb.channels || []).map((ch) => {
    const followersArr = Array.isArray(ch.followers) ? ch.followers : [];
    const isFollowing = Boolean(cleanActor && followersArr.includes(cleanActor));
    const memberCount = (Number(ch.seedFollowerBase) || 0) + followersArr.length;
    const ps = postStatsByChannel[ch.slug] || { count: 0, recent: 0, votes: 0 };
    const ageDays = Math.max(1, (Date.now() - Number(ch.createdAt || Date.now())) / (24 * 60 * 60 * 1000));
    const trendingScore = Math.round((ps.recent * 18 + ps.votes * 10 + followersArr.length * 14 + Math.min(memberCount, 500) * 0.35 + (ch.verified ? 12 : 0)) / Math.pow(ageDays, 0.08));
    return {
      slug: ch.slug,
      name: ch.name,
      tagline: ch.tagline || '',
      description: ch.description || '',
      icon: ch.icon || '✦',
      accent: ch.accent || '#c84b2f',
      coverGradient: ch.coverGradient || `linear-gradient(135deg, #1a1209 0%, ${ch.accent || '#c84b2f'} 100%)`,
      coverImage: ch.coverImage || '',
      category: ch.category || 'other',
      linkedNewsSectors: Array.isArray(ch.linkedNewsSectors) ? ch.linkedNewsSectors : [],
      creatorUsername: ch.creatorUsername || 'marvelist',
      verified: Boolean(ch.verified),
      memberCount,
      postCount: ps.count,
      recentPostCount: ps.recent,
      trendingScore,
      isFollowing,
      rules: Array.isArray(ch.rules) ? ch.rules : [],
      createdAt: ch.createdAt || Date.now()
    };
  });

  const creatorFollowerCounts = {};
  Object.values(publicChannelsDb.userFollows || {}).forEach((list) => {
    if (!Array.isArray(list)) return;
    list.forEach((target) => {
      const t = String(target || '').toLowerCase();
      if (t) creatorFollowerCounts[t] = (creatorFollowerCounts[t] || 0) + 1;
    });
  });
  const followedUsers = cleanActor && Array.isArray(publicChannelsDb.userFollows?.[cleanActor])
    ? publicChannelsDb.userFollows[cleanActor]
    : [];

  const postVotesSummary = {};
  Object.entries(publicChannelsDb.postVotes || {}).forEach(([postId, rec]) => {
    const up = Array.isArray(rec?.up) ? rec.up : [];
    const down = Array.isArray(rec?.down) ? rec.down : [];
    const userVote = cleanActor
      ? (up.includes(cleanActor) ? 1 : (down.includes(cleanActor) ? -1 : 0))
      : 0;
    postVotesSummary[postId] = {
      score: up.length - down.length,
      upvotes: up.length,
      downvotes: down.length,
      userVote
    };
  });

  const postPollsSummary = {};
  Object.entries(publicChannelsDb.postPolls || {}).forEach(([postId, pollRec]) => {
    const summary = normalizePollPayload(pollRec, cleanActor);
    if (summary) postPollsSummary[postId] = summary;
  });

  return {
    ok: true,
    channels,
    followedUsers,
    creatorFollowerCounts,
    postVotes: postVotesSummary,
    postChannels: publicChannelsDb.postChannels || {},
    postPolls: postPollsSummary,
    postGalleries: publicChannelsDb.postGalleries || {},
    postLinkPreviews: publicChannelsDb.postLinkPreviews || {},
    channelPosts: (publicChannelsDb.channelPosts || []).slice(0, 120)
  };
}

app.get('/api/channels', (req, res) => {
  const actorKey = req.query.user || req.query.actor || '';
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildChannelsResponsePayload(actorKey));
});

app.post('/api/channels', express.json({ limit: '2mb' }), (req, res) => {
  const body = req.body || {};
  const rawName = String(body.name || '').trim().slice(0, 48);
  const slug = normalizeChannelSlug(body.slug || rawName);
  const actorKey = normalizeSocialActorKey(body.actorKey || body.creatorUsername || '');
  const creatorUsername = String(body.creatorUsername || '').trim().toLowerCase().replace(/^@/, '').slice(0, 28);

  if (!isValidAuthenticatedUsername(creatorUsername)) {
    return res.status(401).json({ ok: false, error: 'Please sign in with your account to create a public channel.' });
  }
  if (!rawName || rawName.length < 2) {
    return res.status(400).json({ ok: false, error: 'Channel name must be at least 2 characters.' });
  }
  if (!slug || slug.length < 2) {
    return res.status(400).json({ ok: false, error: 'Channel handle must contain at least 2 letters or numbers.' });
  }
  if (slug === 'hotties' || /\b(nsfw|porn|xxx|nude|adult)\b/i.test(`${slug} ${rawName}`)) {
    return res.status(400).json({ ok: false, error: 'That channel name is reserved.' });
  }
  const exists = (publicChannelsDb.channels || []).some((c) => c.slug === slug);
  if (exists) {
    return res.status(409).json({ ok: false, error: `c/${slug} already exists. Try another handle.` });
  }

  const accent = /^#[0-9a-fA-F]{6}$/.test(String(body.accent || '')) ? String(body.accent) : '#c84b2f';
  const icon = String(body.icon || '✦').trim().slice(0, 4) || '✦';
  const tagline = String(body.tagline || '').trim().slice(0, 110);
  const description = String(body.description || tagline || `Public channel for ${rawName}`).trim().slice(0, 360);
  const coverImage = String(body.coverImage || '').trim().slice(0, 600000);
  const category = ['other', 'confession', 'story', 'opinion', 'question', 'games', 'cinema', 'ai', 'science', 'updates'].includes(String(body.category || ''))
    ? String(body.category)
    : 'other';
  const rawRules = Array.isArray(body.rules)
    ? body.rules
    : String(body.rules || '').split('\n');
  const rules = rawRules.map((r) => String(r || '').trim().slice(0, 140)).filter(Boolean).slice(0, 6);

  const newChannel = {
    slug,
    name: rawName,
    tagline,
    description,
    icon,
    accent,
    coverGradient: `linear-gradient(135deg, #171310 0%, ${accent} 100%)`,
    coverImage,
    category,
    linkedNewsSectors: [],
    creatorUsername,
    verified: creatorUsername === 'marvelist',
    seedFollowerBase: 0,
    followers: actorKey ? [actorKey] : [],
    rules: rules.length > 0 ? rules : ['Be respectful and keep discussions constructive.', 'Stay on topic for this channel.'],
    createdAt: Date.now()
  };

  publicChannelsDb.channels.unshift(newChannel);
  savePublicChannelsDb();
  res.status(201).json({
    ok: true,
    channel: {
      ...newChannel,
      memberCount: newChannel.followers.length,
      isFollowing: Boolean(actorKey)
    },
    state: buildChannelsResponsePayload(actorKey)
  });
});

app.post('/api/channels/:slug/follow', express.json(), (req, res) => {
  const slug = normalizeChannelSlug(req.params.slug);
  const actorKey = normalizeSocialActorKey(req.body?.actorKey || req.body?.user || '');
  if (!actorKey) {
    return res.status(400).json({ ok: false, error: 'Missing user identifier.' });
  }
  const ch = (publicChannelsDb.channels || []).find((c) => c.slug === slug);
  if (!ch) {
    return res.status(404).json({ ok: false, error: 'Channel not found.' });
  }
  if (!Array.isArray(ch.followers)) ch.followers = [];
  const idx = ch.followers.indexOf(actorKey);
  let isFollowing;
  if (idx >= 0) {
    ch.followers.splice(idx, 1);
    isFollowing = false;
  } else {
    ch.followers.push(actorKey);
    isFollowing = true;
    const actorUser = actorKey.replace(/^user[_:]/, '');
    if (isValidAuthenticatedUsername(actorUser) && ch.creatorUsername) {
      recordSocialActivity({
        type: 'follow_channel',
        targetUser: ch.creatorUsername,
        actor: actorUser,
        actorUsername: actorUser,
        channelSlug: ch.slug,
        text: `followed your channel c/${ch.slug}`
      });
    }
  }
  savePublicChannelsDb();
  res.json({
    ok: true,
    slug: ch.slug,
    isFollowing,
    memberCount: (Number(ch.seedFollowerBase) || 0) + ch.followers.length
  });
});

app.post('/api/users/:username/follow', express.json(), (req, res) => {
  const target = String(req.params.username || '').trim().toLowerCase().replace(/^@/, '').slice(0, 32);
  const actorKey = normalizeSocialActorKey(req.body?.actorKey || req.body?.user || '');
  if (!target || !actorKey) {
    return res.status(400).json({ ok: false, error: 'Missing username or actor.' });
  }
  if (!publicChannelsDb.userFollows || typeof publicChannelsDb.userFollows !== 'object') {
    publicChannelsDb.userFollows = {};
  }
  const list = Array.isArray(publicChannelsDb.userFollows[actorKey]) ? [...publicChannelsDb.userFollows[actorKey]] : [];
  const idx = list.indexOf(target);
  let isFollowing;
  if (idx >= 0) {
    list.splice(idx, 1);
    isFollowing = false;
  } else {
    list.push(target);
    isFollowing = true;
    const actorUser = actorKey.replace(/^user[_:]/, '');
    if (isValidAuthenticatedUsername(actorUser)) {
      recordSocialActivity({
        type: 'follow_user',
        targetUser: target,
        actor: actorUser,
        actorUsername: actorUser,
        text: 'started following you'
      });
    }
  }
  publicChannelsDb.userFollows[actorKey] = list;
  savePublicChannelsDb();

  let followerCount = 0;
  Object.values(publicChannelsDb.userFollows).forEach((arr) => {
    if (Array.isArray(arr) && arr.includes(target)) followerCount++;
  });
  res.json({
    ok: true,
    username: target,
    isFollowing,
    followerCount,
    followedUsers: list
  });
});

app.post('/api/posts/:postId/vote', express.json(), (req, res) => {
  const postId = String(req.params.postId || '').trim().slice(0, 128);
  const actorKey = normalizeSocialActorKey(req.body?.actorKey || req.body?.user || '');
  const direction = Number(req.body?.direction || 0); // 1, -1, or 0
  if (!postId || !actorKey || ![-1, 0, 1].includes(direction)) {
    return res.status(400).json({ ok: false, error: 'Invalid vote payload.' });
  }
  if (!publicChannelsDb.postVotes || typeof publicChannelsDb.postVotes !== 'object') {
    publicChannelsDb.postVotes = {};
  }
  const rec = publicChannelsDb.postVotes[postId] || { up: [], down: [] };
  rec.up = (Array.isArray(rec.up) ? rec.up : []).filter((k) => k !== actorKey);
  rec.down = (Array.isArray(rec.down) ? rec.down : []).filter((k) => k !== actorKey);
  if (direction === 1) rec.up.push(actorKey);
  if (direction === -1) rec.down.push(actorKey);
  publicChannelsDb.postVotes[postId] = rec;

  // Record upvote notification for known post author
  if (direction === 1) {
    const actorUser = actorKey.replace(/^user[_:]/, '');
    const postObj = (publicChannelsDb.channelPosts || []).find((p) => p && p.id === postId)
      || (cachedPublicBoardPosts || []).find((p) => p && p.id === postId);
    if (postObj && postObj.authorUsername && isValidAuthenticatedUsername(actorUser)) {
      recordSocialActivity({
        type: 'upvote',
        targetUser: postObj.authorUsername,
        actor: actorUser,
        actorUsername: actorUser,
        channelSlug: postObj.channelSlug || '',
        postId,
        text: `upvoted "${String(postObj.title || postObj.body || 'your flow').slice(0, 60)}"`
      });
    }
  }
  savePublicChannelsDb();

  res.json({
    ok: true,
    postId,
    score: rec.up.length - rec.down.length,
    upvotes: rec.up.length,
    downvotes: rec.down.length,
    userVote: direction
  });
});

app.post('/api/channels/:slug/posts', express.json({ limit: '4mb' }), (req, res) => {
  const slug = normalizeChannelSlug(req.params.slug);
  const post = req.body?.post;
  if (!slug || !post || !post.id) {
    return res.status(400).json({ ok: false, error: 'Invalid channel post payload.' });
  }
  if (!isValidAuthenticatedUsername(post.authorUsername)) {
    return res.status(401).json({ ok: false, error: 'Please sign in with your account to post in public channels.' });
  }
  if (!publicChannelsDb.postChannels || typeof publicChannelsDb.postChannels !== 'object') {
    publicChannelsDb.postChannels = {};
  }
  publicChannelsDb.postChannels[post.id] = slug;
  const cleanGallery = Array.isArray(post.gallery)
    ? post.gallery.map((u) => String(u || '').trim()).filter((u) => u && (u.startsWith('http://') || u.startsWith('https://') || u.startsWith('data:image/'))).slice(0, 4).map((u) => u.slice(0, 750000))
    : [];
  if (cleanGallery.length > 0) {
    if (!publicChannelsDb.postGalleries) publicChannelsDb.postGalleries = {};
    publicChannelsDb.postGalleries[String(post.id).slice(0, 128)] = cleanGallery;
  }
  if (post.linkPreview && typeof post.linkPreview === 'object' && post.linkPreview.url) {
    if (!publicChannelsDb.postLinkPreviews) publicChannelsDb.postLinkPreviews = {};
    publicChannelsDb.postLinkPreviews[String(post.id).slice(0, 128)] = {
      url: String(post.linkPreview.url).slice(0, 500),
      title: String(post.linkPreview.title || '').slice(0, 140),
      description: String(post.linkPreview.description || '').slice(0, 220),
      image: String(post.linkPreview.image || '').slice(0, 600),
      siteName: String(post.linkPreview.siteName || '').slice(0, 60),
      domain: String(post.linkPreview.domain || '').slice(0, 80)
    };
  }
  if (post.poll && Array.isArray(post.poll.options) && post.poll.options.length >= 2) {
    if (!publicChannelsDb.postPolls) publicChannelsDb.postPolls = {};
    const pid = String(post.id).slice(0, 128);
    if (!publicChannelsDb.postPolls[pid]) {
      publicChannelsDb.postPolls[pid] = {
        question: String(post.poll.question || '').trim().slice(0, 140),
        expiresAt: post.poll.expiresAt ? Number(post.poll.expiresAt) : null,
        options: post.poll.options.slice(0, 4).map((o, idx) => ({
          id: String(o?.id || `opt_${idx}`).slice(0, 24),
          text: String(typeof o === 'string' ? o : (o?.text || '')).trim().slice(0, 80),
          votes: []
        })).filter((o) => o.text)
      };
    }
  }
  const cleanPost = {
    id: String(post.id).slice(0, 128),
    title: post.title ? String(post.title).slice(0, 120) : null,
    body: String(post.body || ' ').slice(0, 5000),
    hasEmptyBody: Boolean(post.hasEmptyBody),
    tag: String(post.tag || 'other').slice(0, 24),
    customCategory: post.customCategory ? String(post.customCategory).slice(0, 24) : null,
    channelSlug: slug,
    alias: String(post.alias || post.authorUsername).slice(0, 30),
    authorUsername: String(post.authorUsername).trim().toLowerCase().replace(/^@/, '').slice(0, 32),
    authorAvatar: post.authorAvatar ? String(post.authorAvatar).slice(0, 600000) : '',
    authorBio: post.authorBio ? String(post.authorBio).slice(0, 300) : '',
    ownerToken: String(post.ownerToken || '').slice(0, 80),
    imageUrl: post.imageUrl ? String(post.imageUrl).slice(0, 800000) : (cleanGallery[0] || null),
    gallery: cleanGallery.length > 0 ? cleanGallery : null,
    linkUrl: post.linkUrl ? String(post.linkUrl).slice(0, 500) : null,
    linkTitle: post.linkTitle ? String(post.linkTitle).slice(0, 100) : null,
    linkPreview: post.linkPreview || null,
    poll: publicChannelsDb.postPolls?.[String(post.id).slice(0, 128)] ? normalizePollPayload(publicChannelsDb.postPolls[String(post.id).slice(0, 128)], '') : null,
    ts: Number(post.ts || post.createdAt) || Date.now(),
    createdAt: Number(post.createdAt || post.ts) || Date.now()
  };
  publicChannelsDb.channelPosts = [
    cleanPost,
    ...(publicChannelsDb.channelPosts || []).filter((p) => p && p.id !== cleanPost.id)
  ].slice(0, 200);
  savePublicChannelsDb();
  res.json({ ok: true, post: cleanPost });
});

// Store rich metadata (poll definition, multi-photo gallery, link preview) for ANY post
app.post('/api/posts/:postId/meta', express.json({ limit: '4mb' }), (req, res) => {
  const postId = String(req.params.postId || '').trim().slice(0, 128);
  const body = req.body || {};
  if (!postId) return res.status(400).json({ ok: false, error: 'Missing postId.' });
  const actorKey = normalizeSocialActorKey(body.actorKey || '');
  let changed = false;

  if (Array.isArray(body.gallery)) {
    const cleanGallery = body.gallery
      .map((u) => String(u || '').trim())
      .filter((u) => u && (u.startsWith('http://') || u.startsWith('https://') || u.startsWith('data:image/')))
      .slice(0, 4)
      .map((u) => u.slice(0, 750000));
    if (cleanGallery.length > 0) {
      if (!publicChannelsDb.postGalleries) publicChannelsDb.postGalleries = {};
      publicChannelsDb.postGalleries[postId] = cleanGallery;
      changed = true;
    }
  }
  if (body.linkPreview && typeof body.linkPreview === 'object' && body.linkPreview.url) {
    if (!publicChannelsDb.postLinkPreviews) publicChannelsDb.postLinkPreviews = {};
    publicChannelsDb.postLinkPreviews[postId] = {
      url: String(body.linkPreview.url).slice(0, 500),
      title: String(body.linkPreview.title || '').slice(0, 140),
      description: String(body.linkPreview.description || '').slice(0, 220),
      image: String(body.linkPreview.image || '').slice(0, 600),
      siteName: String(body.linkPreview.siteName || '').slice(0, 60),
      domain: String(body.linkPreview.domain || '').slice(0, 80)
    };
    changed = true;
  }
  if (body.poll && Array.isArray(body.poll.options) && body.poll.options.length >= 2) {
    if (!publicChannelsDb.postPolls) publicChannelsDb.postPolls = {};
    if (!publicChannelsDb.postPolls[postId]) {
      publicChannelsDb.postPolls[postId] = {
        question: String(body.poll.question || '').trim().slice(0, 140),
        expiresAt: body.poll.expiresAt ? Number(body.poll.expiresAt) : null,
        options: body.poll.options.slice(0, 4).map((o, idx) => ({
          id: String(o?.id || `opt_${idx}`).slice(0, 24),
          text: String(typeof o === 'string' ? o : (o?.text || '')).trim().slice(0, 80),
          votes: []
        })).filter((o) => o.text)
      };
      changed = true;
    }
  }
  if (changed) savePublicChannelsDb();
  res.json({
    ok: true,
    postId,
    poll: publicChannelsDb.postPolls?.[postId] ? normalizePollPayload(publicChannelsDb.postPolls[postId], actorKey) : null,
    gallery: publicChannelsDb.postGalleries?.[postId] || null,
    linkPreview: publicChannelsDb.postLinkPreviews?.[postId] || null
  });
});

// Cast or change a vote on a post poll
app.post('/api/posts/:postId/poll-vote', express.json(), (req, res) => {
  const postId = String(req.params.postId || '').trim().slice(0, 128);
  const optionId = String(req.body?.optionId || '').trim().slice(0, 24);
  const actorKey = normalizeSocialActorKey(req.body?.actorKey || req.body?.user || '');
  if (!postId || !optionId || !actorKey) {
    return res.status(400).json({ ok: false, error: 'Missing poll vote fields.' });
  }
  const poll = publicChannelsDb.postPolls?.[postId];
  if (!poll || !Array.isArray(poll.options)) {
    return res.status(404).json({ ok: false, error: 'Poll not found.' });
  }
  if (poll.expiresAt && Date.now() > Number(poll.expiresAt)) {
    return res.status(400).json({ ok: false, error: 'This poll has closed.' });
  }
  const targetOpt = poll.options.find((o) => o && o.id === optionId);
  if (!targetOpt) return res.status(404).json({ ok: false, error: 'Poll option not found.' });

  const alreadyVotedThis = Array.isArray(targetOpt.votes) && targetOpt.votes.includes(actorKey);
  poll.options.forEach((o) => {
    o.votes = (Array.isArray(o.votes) ? o.votes : []).filter((v) => v !== actorKey);
  });
  if (!alreadyVotedThis) targetOpt.votes.push(actorKey);
  savePublicChannelsDb();

  res.json({ ok: true, postId, poll: normalizePollPayload(poll, actorKey) });
});

// Activity Inbox Endpoints (replies, @mentions, follows, upvotes)
app.get('/api/activity', (req, res) => {
  const userLower = String(req.query.user || '').trim().toLowerCase().replace(/^@/, '');
  res.setHeader('Cache-Control', 'no-store');
  if (!isValidAuthenticatedUsername(userLower)) {
    return res.json({ ok: true, items: [], unreadCount: 0 });
  }
  const items = (publicChannelsDb.activities || []).filter((a) => a && a.targetUser === userLower).slice(0, 100);
  const unreadCount = items.filter((a) => !a.read).length;
  res.json({ ok: true, items, unreadCount });
});

app.post('/api/activity/mark-read', express.json(), (req, res) => {
  const userLower = String(req.body?.user || '').trim().toLowerCase().replace(/^@/, '');
  if (!isValidAuthenticatedUsername(userLower)) {
    return res.status(400).json({ ok: false, error: 'Invalid user.' });
  }
  let changed = 0;
  (publicChannelsDb.activities || []).forEach((a) => {
    if (a && a.targetUser === userLower && !a.read) {
      a.read = true;
      changed++;
    }
  });
  if (changed > 0) savePublicChannelsDb();
  res.json({ ok: true, marked: changed });
});

app.post('/api/activity/emit', express.json(), (req, res) => {
  const body = req.body || {};
  const actorUsername = String(body.actorUsername || '').trim().toLowerCase().replace(/^@/, '');
  if (!isValidAuthenticatedUsername(actorUsername)) {
    return res.status(401).json({ ok: false, error: 'Sign in required.' });
  }
  const act = recordSocialActivity({
    type: body.type || 'mention',
    targetUser: body.targetUser,
    actor: body.actor || actorUsername,
    actorUsername,
    channelSlug: body.channelSlug || '',
    postId: body.postId || '',
    text: body.text || ''
  });
  if (act) savePublicChannelsDb();
  res.json({ ok: true, activity: act });
});

// SSRF-safe OpenGraph Link Preview fetcher
const linkPreviewCache = new Map();

function isBlockedPreviewHost(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  return false;
}

function decodeHtmlEntitiesSimple(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaTag(html, patterns) {
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return decodeHtmlEntitiesSimple(m[1]);
  }
  return '';
}

app.get('/api/link-preview', async (req, res) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl || rawUrl.length > 500) {
    return res.status(400).json({ ok: false, error: 'Invalid URL.' });
  }
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
  } catch (e) {
    return res.status(400).json({ ok: false, error: 'Malformed URL.' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || isBlockedPreviewHost(parsed.hostname)) {
    return res.status(400).json({ ok: false, error: 'URL host not allowed.' });
  }
  const normalizedUrl = parsed.toString();
  const domain = parsed.hostname.replace(/^www\./, '');
  const cached = linkPreviewCache.get(normalizedUrl);
  if (cached && (Date.now() - cached.ts) < 60 * 60 * 1000) {
    return res.json({ ok: true, preview: cached.data });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch(normalizedUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PaperFlowPreview/1.0; +https://paperflow.hs.vc)',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    if (!resp.ok) {
      return res.json({ ok: true, preview: { url: normalizedUrl, title: domain, description: '', image: '', siteName: domain, domain } });
    }
    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
      return res.json({ ok: true, preview: { url: normalizedUrl, title: domain, description: '', image: '', siteName: domain, domain } });
    }
    const html = (await resp.text()).slice(0, 120000);
    const title = extractMetaTag(html, [
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i,
      /<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i,
      /<title[^>]*>([^<]+)<\/title>/i
    ]).slice(0, 140) || domain;
    const description = extractMetaTag(html, [
      /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i,
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i
    ]).slice(0, 220);
    let image = extractMetaTag(html, [
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i
    ]).slice(0, 600);
    if (image && !/^https?:\/\//i.test(image)) {
      try { image = new URL(image, normalizedUrl).toString(); } catch (e) { image = ''; }
    }
    const siteName = extractMetaTag(html, [
      /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i
    ]).slice(0, 60) || domain;

    const preview = { url: normalizedUrl, title, description, image, siteName, domain };
    if (linkPreviewCache.size >= 200) {
      const firstKey = linkPreviewCache.keys().next().value;
      if (firstKey) linkPreviewCache.delete(firstKey);
    }
    linkPreviewCache.set(normalizedUrl, { ts: Date.now(), data: preview });
    res.json({ ok: true, preview });
  } catch (err) {
    res.json({ ok: true, preview: { url: normalizedUrl, title: domain, description: '', image: '', siteName: domain, domain } });
  } finally {
    clearTimeout(timer);
  }
});

// In-memory index.html cache keyed by mtimeMs + pre-gzipped buffer for near-instant loads
const _indexHtmlCache = { mtimeMs: 0, html: '', gzCache: new Map() };
function getCachedIndexHtml(indexPath) {
  let stat;
  try {
    stat = fs.statSync(indexPath);
  } catch (e) {
    return null;
  }
  if (_indexHtmlCache.html && _indexHtmlCache.mtimeMs === stat.mtimeMs) {
    return _indexHtmlCache;
  }
  const html = fs.readFileSync(indexPath, 'utf-8');
  _indexHtmlCache.mtimeMs = stat.mtimeMs;
  _indexHtmlCache.html = html;
  _indexHtmlCache.gzCache.clear();
  return _indexHtmlCache;
}

function sendHtmlMaybeGzip(req, res, html, cacheKey = '') {
  const acceptsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (!acceptsGzip) {
    res.send(html);
    return;
  }
  if (cacheKey && _indexHtmlCache.gzCache.has(cacheKey)) {
    const gz = _indexHtmlCache.gzCache.get(cacheKey);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(gz.length));
    res.end(gz);
    return;
  }
  zlib.gzip(Buffer.from(html, 'utf8'), { level: 5 }, (err, gz) => {
    if (err || res.headersSent) {
      if (!res.headersSent) res.send(html);
      return;
    }
    if (cacheKey && _indexHtmlCache.gzCache.size < 8) {
      _indexHtmlCache.gzCache.set(cacheKey, gz);
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(gz.length));
    res.end(gz);
  });
}

async function serveAppWithSeo(req, res) {
  const baseUrl = getBaseUrl(req);
  const postId = req.query.post || (req.path.startsWith('/flow/') ? req.path.replace(/^\/flow\//, '') : null);
  const indexPath = path.join(__dirname, 'index.html');
  const cached = getCachedIndexHtml(indexPath);
  if (!cached) {
    res.status(404).send('Not found');
    return;
  }

  let html = cached.html;
  let fastCacheKey = postId ? '' : (baseUrl || 'default');

  // Sync canonical and og:url with dynamic baseUrl
  if (baseUrl && baseUrl !== 'https://paperflow.hs.vc') {
    html = html.replace(/https:\/\/paperflow\.hs\.vc\//g, `${baseUrl}/`);
  }

  if (postId) {
    try {
      let author = 'Anonymous';
      let bodyText = '';
      let imageUrl = null;
      let category = 'other';

      if (postId.startsWith('__ainews__')) {
        const item = (aiTechNewsState.items || []).find((i) => i.id === postId);
        if (item) {
          author = item.source || 'Paper Flow AI News';
          bodyText = item.title ? `${item.title}: ${item.snippet || ''}` : item.snippet || '';
          category = 'news';
          imageUrl = item.imageUrl || null;
        }
      }

      if (!bodyText) {
        const cachedBoardItem = cachedPublicBoardPosts.find((p) => p.id === postId);
        if (cachedBoardItem) {
          author = cachedBoardItem.authorUsername || cachedBoardItem.alias || 'Anonymous';
          bodyText = cachedBoardItem.body || '';
          imageUrl = cachedBoardItem.imageUrl || null;
          category = cachedBoardItem.customCategory || cachedBoardItem.tag || 'other';
        }
      }

      if (!bodyText) {
        const cachedSeo = seoPostCache.get(postId);
        if (cachedSeo && Date.now() - cachedSeo.ts < 15 * 60 * 1000) {
          author = cachedSeo.author;
          bodyText = cachedSeo.bodyText;
          imageUrl = cachedSeo.imageUrl;
          category = cachedSeo.category;
        } else if (Date.now() >= firestoreQuotaBackoffUntil) {
          const docRes = await fetch(
            `https://firestore.googleapis.com/v1/projects/memo-board-4d45b/databases/(default)/documents/posts/${encodeURIComponent(postId)}`,
            { headers: { 'Accept': 'application/json' } }
          );
          if (docRes.ok) {
            const docData = await docRes.json();
            if (docData && docData.fields) {
              const f = docData.fields;
              author = f.authorUsername?.stringValue || f.alias?.stringValue || 'Anonymous';
              bodyText = f.body?.stringValue || '';
              imageUrl = f.imageUrl?.stringValue || f.photoUrl?.stringValue || null;
              category = f.category?.stringValue || f.tag?.stringValue || 'other';
              if (seoPostCache.size > 200) seoPostCache.clear();
              seoPostCache.set(postId, { ts: Date.now(), author, bodyText, imageUrl, category });
            }
          } else {
            const errText = await docRes.text().catch(() => '');
            triggerFirestoreQuotaBackoff(docRes.status, errText);
          }
        }
      }

      if (bodyText) {
        const cleanSnippet = bodyText.replace(/\s+/g, ' ').trim();
        const shortTitle = cleanSnippet.length > 60 ? (cleanSnippet.slice(0, 57) + '…') : cleanSnippet;
        const pageTitle = `${shortTitle} — Paper Flow`;
        const pageDesc = `Read this ${category} flow by ${author} on Paper Flow: ${cleanSnippet.slice(0, 150)}${cleanSnippet.length > 150 ? '…' : ''}`;
        const postUrl = `${baseUrl}/?post=${encodeURIComponent(postId)}`;
        const shareImg = imageUrl || `${baseUrl}/pwa-512x512.png`;

        html = html
          .replace(/<title>.*?<\/title>/i, `<title>${escapeXml(pageTitle)}</title>`)
          .replace(/<meta\s+name="description"\s+content=".*?"\s*\/?>/i, `<meta name="description" content="${escapeXml(pageDesc)}" />`)
          .replace(/<link\s+rel="canonical"\s+id="seoCanonicalLink"\s+href=".*?"\s*\/?>/i, `<link rel="canonical" id="seoCanonicalLink" href="${escapeXml(postUrl)}" />`)
          .replace(/<meta\s+property="og:title"\s+content=".*?"\s*\/?>/i, `<meta property="og:title" content="${escapeXml(pageTitle)}" />`)
          .replace(/<meta\s+property="og:description"\s+content=".*?"\s*\/?>/i, `<meta property="og:description" content="${escapeXml(pageDesc)}" />`)
          .replace(/<meta\s+property="og:url"\s+id="seoOgUrl"\s+content=".*?"\s*\/?>/i, `<meta property="og:url" id="seoOgUrl" content="${escapeXml(postUrl)}" />`)
          .replace(/<meta\s+property="og:image"\s+id="seoOgImage"\s+content=".*?"\s*\/?>/i, `<meta property="og:image" id="seoOgImage" content="${escapeXml(shareImg)}" />`)
          .replace(/<meta\s+name="twitter:title"\s+content=".*?"\s*\/?>/i, `<meta name="twitter:title" content="${escapeXml(pageTitle)}" />`)
          .replace(/<meta\s+name="twitter:description"\s+content=".*?"\s*\/?>/i, `<meta name="twitter:description" content="${escapeXml(pageDesc)}" />`)
          .replace(/<meta\s+name="twitter:image"\s+id="seoTwitterImage"\s+content=".*?"\s*\/?>/i, `<meta name="twitter:image" id="seoTwitterImage" content="${escapeXml(shareImg)}" />`);
      }
    } catch (e) {
      console.error('Error in post SEO rendering:', e);
    }
  }

  sendHtmlMaybeGzip(req, res, html, fastCacheKey);
}

app.get('/', (req, res) => {
  serveAppWithSeo(req, res);
});

app.get('/index.html', (req, res) => {
  serveAppWithSeo(req, res);
});

app.get('/flow/:id', (req, res) => {
  serveAppWithSeo(req, res);
});

app.use(express.static(__dirname, { index: false, maxAge: '1h' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '7d' }));

app.use((req, res) => {
  serveAppWithSeo(req, res);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
