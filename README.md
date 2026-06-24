# hianime-api

REST API for [hianime.ad](https://hianime.ad) — search anime, browse episodes, and resolve HLS streams from all embed providers.

## Requirements

- Node.js 18+

## Setup

```bash
npm install
npm start
```

Server runs on `http://localhost:3000` by default (configurable via `PORT` env).

## Deployment

Works on any Node.js host. **No Chrome required** for most providers.

| Provider | Method | Chrome needed? |
|---|---|---|
| HD-1 (vibeplayer.site) | regex | no |
| HD-2 (bibiemb.xyz) | regex | no |
| StreamHG (otakuhg.site) | packed JS unpack | no |
| Earnvids (otakuvid.online) | packed JS unpack | no |
| Doodstream (playmogo.com) | puppeteer | yes (blocked by Cloudflare) |

Without Chrome, 12/13 providers resolve. Doodstream is Cloudflare-blocked regardless.

```bash
npm install
npm start
```

## Endpoints

### `GET /api/search?q=<query>`

Search anime by keyword.

```bash
curl 'http://localhost:3000/api/search?q=call+of+the+night'
```

### `GET /api/anime/:slug`

Get anime info (title, poster, description, genres, stats).

```bash
curl 'http://localhost:3000/api/anime/call-of-the-night'
```

### `GET /api/anime/:slug/full`

Anime info + MyAnimeList relations (prequels, sequels, side stories, etc.).

```bash
curl 'http://localhost:3000/api/anime/call-of-the-night/full'
```

### `GET /api/anime/:slug/episodes`

List all episodes with titles.

```bash
curl 'http://localhost:3000/api/anime/call-of-the-night/episodes'
```

### `GET /api/anime/:slug/episode/:num`

Get embed URLs for a specific episode (sub/dub/hsub categories with providers).

```bash
curl 'http://localhost:3000/api/anime/call-of-the-night/episode/1'
```

### `GET /api/anime/:slug/episode/:num/streams`

Resolve ALL providers and return actual HLS stream URLs with quality variants. Providers are resolved in parallel (~5s).

```bash
curl 'http://localhost:3000/api/anime/call-of-the-night/episode/1/streams'
```

Response structure:

```json
{
  "slug": "call-of-the-night",
  "episode": 1,
  "embeds": {
    "sub": {
      "HD-1": {
        "embed_url": "https://vibeplayer.site/...",
        "subtitle": "https://cdn.anizara.store/subtitles/.../eng-2.vtt",
        "stream": {
          "master_m3u8": "https://.../master.m3u8",
          "variants": [
            { "name": "1080p", "resolution": "1920x1080", "bandwidth_kbps": 5500, "url": "..." },
            { "name": "720p",  "resolution": "1280x720",  "bandwidth_kbps": 2800, "url": "..." },
            { "name": "360p",  "resolution": "640x360",   "bandwidth_kbps": 800,  "url": "..." }
          ]
        }
      }
    }
  }
}
```

### `GET /api/extract?url=<embed_url>`

Resolve a single embed URL to its HLS stream. Useful for debugging.

```bash
curl 'http://localhost:3000/api/extract?url=https://vibeplayer.site/b459bd61d4a2b68f'
```

### `POST /api/extract`

Same as GET but with JSON body.

```bash
curl -X POST http://localhost:3000/api/extract \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://vibeplayer.site/b459bd61d4a2b68f"}'
```

## Provider Support

| Provider | Domain | Fast Path | Resolved |
|---|---|---|---|
| HD-1 | vibeplayer.site | regex | ✓ |
| HD-2 | bibiemb.xyz | regex | ✓ |
| StreamHG | otakuhg.site | network intercept | ✓ |
| Earnvids | otakuvid.online | network intercept | ✓ |
| Doodstream | playmogo.com | — | ✗ (Cloudflare) |

All working providers return 1080p, 720p, 360p variants (some also 480p).

## Categories

Each episode returns streams organized by category:
- **sub** — subtitled with subtitle URL
- **dub** — English dubbed
- **hsub** — hardcoded subtitles (no separate subtitle track)
