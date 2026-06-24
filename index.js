import express from 'express';
import cors from 'cors';
import axios from 'axios';
import * as cheerio from 'cheerio';
let puppeteer;
try { puppeteer = (await import('puppeteer-core')).default; } catch {}
try { puppeteer = puppeteer || (await import('puppeteer')).default; } catch {}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const hianime = axios.create({
  baseURL: 'https://hianime.ad',
  headers: { 'User-Agent': UA },
  timeout: 15000,
});

let browser;
let browserBusy = 0;
const MAX_CONCURRENT = 12;
const PUPPET_TIMEOUT = 5000;
const pendingQueue = [];

async function acquirePage() {
  const b = await getBrowser();
  if (!b) return null;
  if (browserBusy >= MAX_CONCURRENT) {
    await new Promise(r => pendingQueue.push(r));
  }
  browserBusy++;
  const page = await b.newPage();
  await page.setUserAgent(UA);
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });
  return page;
}

async function releasePage(page) {
  if (!page) return;
  await page.close().catch(() => {});
  browserBusy--;
  if (pendingQueue.length) pendingQueue.shift()();
}

let browserPromise;
async function getBrowser() {
  if (!puppeteer) return null;
  if (browserPromise) return browserPromise;
  browserPromise = (async () => {
    if (browser) {
      try { await browser.version(); return browser; } catch { browser = null; }
    }
    try {
      const { existsSync } = await import('fs');
      const local = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      if (existsSync(local)) {
        browser = await puppeteer.launch({ executablePath: local, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'] });
      } else {
        browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'] });
      }
    } catch { browser = null; }
    return browser;
  })();
  return browserPromise;
}

function unpackPackedScript(html) {
  const idx = html.indexOf('eval(function(p,a,c,k,e,d)');
  if (idx === -1) return null;

  const fnEndIdx = html.indexOf("}('", idx);
  if (fnEndIdx === -1) return null;

  const callStart = fnEndIdx + 1;
  let depth = 0, end = -1;
  for (let i = callStart; i < html.length; i++) {
    if (html[i] === '(') depth++;
    else if (html[i] === ')') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end === -1) return null;

  const argsStr = html.substring(callStart + 1, end - 1);
  const args = [];
  let d = 0, cur = '', inStr = false, sq = false;
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (inStr) { cur += ch; if (ch === (sq ? "'" : '"') && argsStr[i - 1] !== '\\') inStr = false; }
    else if (ch === "'" || ch === '"') { cur += ch; inStr = true; sq = (ch === "'"); }
    else if (ch === '(' || ch === '[' || ch === '{') { d++; cur += ch; }
    else if (ch === ')' || ch === ']' || ch === '}') { d--; cur += ch; }
    else if (ch === ',' && d === 0 && !inStr) { args.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  if (args.length < 4) return null;

  const packedStr = args[0].replace(/^'|'$/g, '');
  const radix = parseInt(args[1]);
  const count = parseInt(args[2]);
  const dictM = args[3].match(/^'(.+)'\.split/);
  if (!dictM) return null;
  const dict = dictM[1].split('|');

  let result = packedStr;
  for (let i = 0; i < Math.min(count, dict.length); i++) {
    if (dict[i]) {
      const re = new RegExp('\\b' + i.toString(radix) + '\\b', 'g');
      result = result.replace(re, dict[i]);
    }
  }
  return result;
}

async function resolveFromPacked(embedUrl) {
  const domain = new URL(embedUrl).hostname;
  try {
    const { data: html } = await axios.get(embedUrl, {
      headers: { 'User-Agent': UA },
      timeout: 10000,
    });
    const unpacked = unpackPackedScript(html);
    if (!unpacked) return null;

    let streamUrl = null;
    const hls4 = unpacked.match(/"hls4":"([^"]+)"/);
    if (hls4) streamUrl = hls4[1];

    if (!streamUrl) {
      const hls3 = unpacked.match(/"hls3":"([^"]+)"/);
      if (hls3) streamUrl = hls3[1];
    }

    if (!streamUrl) return null;
    if (streamUrl.startsWith('/')) streamUrl = `https://${domain}${streamUrl}`;

    return await parseMasterM3u8(streamUrl, embedUrl, null);
  } catch { return null; }
}

async function resolveEmbed(embedUrl) {
  try {
    const { data: html } = await axios.get(embedUrl, {
      headers: { 'User-Agent': UA },
      timeout: 10000,
    });
    const srcMatch = html.match(/const src\s*=\s*"(https:\/\/[^"]+?\/master\.m3u8[^"]*)"/);
    if (srcMatch) {
      const masterUrl = srcMatch[1];
      const subMatch = html.match(/const subtitle\s*=\s*"([^"]+)"/);
      const subtitle = subMatch ? subMatch[1] : null;
      return await parseMasterM3u8(masterUrl, embedUrl, subtitle);
    }
  } catch {}

  const packedResult = await resolveFromPacked(embedUrl);
  if (packedResult) return packedResult;

  const page = await acquirePage();
  if (!page) {
    return { embed_url: embedUrl, master_m3u8: null, subtitle: null, variants: [], note: 'No browser available (install puppeteer)' };
  }

  try {
    let cloudflare = false;
    const navigation = page.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: PUPPET_TIMEOUT }).catch(() => {});

    const m3u8Url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => resolve(null), PUPPET_TIMEOUT);
      page.on('request', req => {
        const url = req.url();
        if (url.includes('/cdn-cgi/')) cloudflare = true;
        if (url.includes('.m3u8') || url.includes('master.txt') || /\/[^/]+_o\/[^/]+\.txt$/.test(url)) {
          clearTimeout(timeout);
          resolve(url.split('?')[0]);
        }
        req.continue();
      });
      page.setRequestInterception(true);
      navigation.then(() => {
        if (cloudflare) {
          clearTimeout(timeout);
          resolve(null);
        }
      });
    });

    await navigation.catch(() => {});
    if (!m3u8Url) {
      cloudflare = cloudflare || page.url().includes('/cdn-cgi/');
      try { cloudflare = cloudflare || await page.evaluate(() =>
        document.title.includes('Just a moment') || !!document.querySelector('#cf-challenge-wrapper, .cf-browser-verification')
      ); } catch {}
    }

    await releasePage(page);

    if (m3u8Url) {
      return await parseMasterM3u8(m3u8Url, embedUrl, null);
    }

    if (cloudflare) {
      return { embed_url: embedUrl, master_m3u8: null, subtitle: null, variants: [], note: 'Blocked by Cloudflare challenge' };
    }

    return { embed_url: embedUrl, master_m3u8: null, subtitle: null, variants: [], note: 'No HLS stream found' };
  } catch (err) {
    await releasePage(page).catch(() => {});
    return { embed_url: embedUrl, master_m3u8: null, subtitle: null, variants: [], error: err.message };
  }
}

async function parseMasterM3u8(masterUrl, embedUrl, subtitle = null) {
  const { data: m3u8 } = await axios.get(masterUrl, {
    headers: { 'User-Agent': UA, Referer: new URL(embedUrl).origin },
    timeout: 10000,
  });

  const base = masterUrl.substring(0, masterUrl.lastIndexOf('/') + 1);
  const variants = [];
  const lines = m3u8.split('\n');

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const resMatch = lines[i].match(/RESOLUTION=(\d+x\d+)/);
    const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
    const nameMatch = lines[i].match(/NAME="([^"]+)"/);
    const resolution = resMatch ? resMatch[1] : 'unknown';
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const name = nameMatch ? nameMatch[1] : resolution;
    if (i + 1 < lines.length && !lines[i + 1].startsWith('#')) {
      const pl = lines[i + 1].trim();
      variants.push({
        name,
        resolution,
        bandwidth_kbps: Math.round(bandwidth / 1000),
        url: pl.startsWith('http') ? pl : base + pl,
      });
    }
  }

  variants.sort((a, b) => b.bandwidth_kbps - a.bandwidth_kbps);
  return { master_m3u8: masterUrl, subtitle, variants };
}

async function searchAnime(query) {
  const { data } = await hianime.get('/filter', { params: { keyword: query } });
  const $ = cheerio.load(data);
  const results = [];

  $('.flw-item').each((_, el) => {
    const $el = $(el);
    const href = $el.find('.dynamic-name').attr('href') || '';
    const slug = href.replace('/anime/', '');
    const title = $el.find('.dynamic-name').text().trim();
    const poster = $el.find('.film-poster-img').attr('data-src') || $el.find('.film-poster-img').attr('src') || null;
    const type = $el.find('.fdi-item:first').text().trim();
    const year = $el.find('.fdi-duration').text().trim();
    const sub = $el.find('.tick-sub').text().trim();
    const dub = $el.find('.tick-dub').text().trim();
    if (slug) results.push({ title, slug, url: `https://hianime.ad${href}`, poster, type, year, sub, dub });
  });

  return results;
}

async function getAnimeInfo(slug) {
  const { data } = await hianime.get(`/anime/${slug}`);
  const $ = cheerio.load(data);

  const titleEn = $('.dynamic-name[data-en]').attr('data-en') || $('.film-name.dynamic-name').text().trim();
  const titleJp = $('.dynamic-name[data-jp]').attr('data-jp') || null;
  const poster = $('.film-poster-img').attr('src') || null;
  const cover = $('.anis-cover').css('background-image')?.replace(/url\(['"]?(.*?)['"]?\)/, '$1') || null;
  const description = $('.film-description .text').text().trim().replace(/\s+/g, ' ') || null;

  const info = {};
  $('.anisc-info .item').each((_, el) => {
    const $el = $(el);
    const label = $el.find('.item-head').text().replace(':', '').trim().toLowerCase();
    const values = [];
    $el.find('.name, a').each((_, v) => { const t = $(v).text().trim(); if (t) values.push(t); });
    if ($el.find('a').length) {
      const links = [];
      $el.find('a').each((_, a) => {
        const href = $(a).attr('href') || '';
        links.push({ name: $(a).text().trim(), url: href.startsWith('http') ? href : `https://hianime.ad${href}` });
      });
      info[label] = links;
    } else if (values.length) {
      info[label] = values.join(', ');
    }
  });

  const pg = $('.film-stats .tick-pg').text().trim() || null;
  const subCount = $('.film-stats .tick-sub').text().trim() || null;
  const dubCount = $('.film-stats .tick-dub').text().trim() || null;
  const type = $('.film-stats .item:first').text().trim() || null;
  const releaseYear = $('.film-stats .item:last').text().trim() || null;

  return {
    title: titleEn, jp_title: titleJp, slug,
    url: `https://hianime.ad/anime/${slug}`,
    poster, cover, description, pg_rating: pg, type, release_year: releaseYear,
    sub_episodes: subCount, dub_episodes: dubCount, info,
  };
}

async function getEpisodes(slug) {
  const { data } = await hianime.get(`/watch/${slug}/ep-1`);
  const $ = cheerio.load(data);
  const episodes = [];

  $('.ssl-item.ep-item').each((_, el) => {
    const $el = $(el);
    const href = $el.attr('href') || '';
    const epNum = parseInt($el.attr('data-num'), 10);
    const title = $el.attr('title') || $el.find('.ep-name').text().trim() || `Episode ${epNum}`;
    if (epNum && href) episodes.push({ episode: epNum, title, url: `https://hianime.ad${href}` });
  });

  return episodes.sort((a, b) => a.episode - b.episode);
}

async function getEpisodeEmbeds(slug, episode) {
  const { data: html } = await hianime.get(`/watch/${slug}/ep-${episode}`);
  const $ = cheerio.load(html);

  const dbIdMatch = html.match(/api-ani\.(?:cimovix|anizara)\.store\/episode\/(\d+)/);
  const dbId = dbIdMatch ? parseInt(dbIdMatch[1], 10) : null;

  const embeds = {};
  $('.ps__-list.server-items').each((_, el) => {
    const $el = $(el);
    const type = ($el.attr('data-id') || '').toLowerCase();
    embeds[type] = {};
    $el.find('[data-video]').each((_, item) => {
      const $item = $(item);
      const videoUrl = $item.attr('data-video') || '';
      const label = $item.text().trim();
      let embedUrl = videoUrl;
      let subtitle = null;
      if (videoUrl.includes('?sub=')) {
        [embedUrl, subtitle] = videoUrl.split('?sub=');
      } else {
        const u = new URL(videoUrl, 'https://hianime.ad');
        subtitle = u.searchParams.get('sub_1') || u.searchParams.get('caption_1') || null;
        embedUrl = videoUrl.includes('?') ? videoUrl.split('?')[0] : videoUrl;
      }
      embeds[type][label] = { embed_url: embedUrl, subtitle };
    });
  });

  return { db_id: dbId, episode, url: `https://hianime.ad/watch/${slug}/ep-${episode}`, embeds };
}

async function searchMalAnime(query) {
  try {
    const { data } = await axios.get('https://api.jikan.moe/v4/anime', {
      params: { q: query, limit: 1, type: 'tv' },
      timeout: 10000,
    });
    return data.data?.[0] || null;
  } catch { return null; }
}

async function getMalAnimeRelations(malId) {
  try {
    const { data } = await axios.get(`https://api.jikan.moe/v4/anime/${malId}/relations`, { timeout: 10000 });
    return data.data || [];
  } catch { return []; }
}

app.get('/', (_req, res) => {
  res.json({
    name: 'hianime-api',
    description: 'REST API for hianime.ad — search, episodes, streams & more',
    endpoints: {
      search: 'GET /api/search?q=<query>',
      anime_info: 'GET /api/anime/:slug',
      anime_info_full: 'GET /api/anime/:slug/full  (includes MAL relations)',
      episodes: 'GET /api/anime/:slug/episodes',
      episode: 'GET /api/anime/:slug/episode/:num',
      episode_streams: 'GET /api/anime/:slug/episode/:num/streams  (resolves ALL providers)',
      extract: 'GET /api/extract?url=<embed_url>',
      extract_post: 'POST /api/extract  { "url": "..." }',
    },
  });
});

app.get('/api/search', async (req, res) => {
  try {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Missing ?q= query' });
    const results = await searchAnime(q);
    res.json({ count: results.length, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/anime/:slug', async (req, res) => {
  try {
    res.json(await getAnimeInfo(req.params.slug));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/anime/:slug/full', async (req, res) => {
  try {
    const info = await getAnimeInfo(req.params.slug);
    const mal = await searchMalAnime(info.title);
    if (mal) {
      info.mal_id = mal.mal_id;
      info.mal_url = mal.url;
      info.mal_score = mal.score;
      info.mal_rank = mal.rank;
      info.mal_popularity = mal.popularity;
      info.trailer = mal.trailer?.url || null;
      const relations = await getMalAnimeRelations(mal.mal_id);
      info.relations = relations.map(r => ({
        relation: r.relation,
        entries: r.entry.map(e => ({
          mal_id: e.mal_id, name: e.name, type: e.type,
          url: `https://myanimelist.net/${e.type}/${e.mal_id}`,
        })),
      }));
    }
    res.json(info);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/anime/:slug/episodes', async (req, res) => {
  try {
    const episodes = await getEpisodes(req.params.slug);
    res.json({ slug: req.params.slug, total: episodes.length, episodes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/anime/:slug/episode/:num', async (req, res) => {
  try {
    res.json(await getEpisodeEmbeds(req.params.slug, parseInt(req.params.num, 10)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/anime/:slug/episode/:num/streams', async (req, res) => {
  try {
    const num = parseInt(req.params.num, 10);
    const { db_id, url, embeds } = await getEpisodeEmbeds(req.params.slug, num);

    const resolved = {};
    const tasks = [];
    for (const [type, servers] of Object.entries(embeds)) {
      resolved[type] = {};
      for (const [label, info] of Object.entries(servers)) {
        const key = { type, label };
        tasks.push(
          resolveEmbed(info.embed_url).then(stream => {
            resolved[key.type][key.label] = { ...info, stream };
          })
        );
      }
    }
    await Promise.all(tasks);

    res.json({ slug: req.params.slug, episode: num, url, db_id, embeds: resolved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/extract', async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).json({ error: 'Missing ?url= parameter' });
    res.json(await resolveEmbed(url));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/extract', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'Missing url in body' });
    res.json(await resolveEmbed(url));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`hianime-api running on http://localhost:${PORT}`);
  getBrowser().catch(() => {});
});
