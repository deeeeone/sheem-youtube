# Sheem YouTube

A [Sheem](https://sheem.co) addon that finds songs on YouTube Music and returns playable audio stream links, best quality first. The whole thing runs on Cloudflare Workers — no VPS, no tunnel.

## How it works

Sheem sends the addon a song (Deezer id, title, artist, album, duration). The addon:

1. Fills in missing details from the Deezer API when a `deezer` id is given.
2. Searches YouTube Music via the InnerTube API and picks the video that is the same recording (title, version tag, artist and duration must all agree).
3. Asks YouTube's player endpoint for the video's audio formats through the IOS_PRODUCER client, which returns direct, unencrypted `audio/mp4` URLs (itags 139/140) with no PO token and no 60-second cap.
4. Returns opaque `/audio/<token>` links instead of the googlevideo URLs. The token is AES-GCM sealed (video id + itag + expiry); playback is locked to the `music.sheem.co` referrer when a browser user-agent is present.

`/audio/<token>` serves the full track: the addon caches the bytes in the Workers Cache API (6h TTL) and answers byte-range requests itself, so seeking works. Cold downloads fetch the whole file through the relay in one invocation, since googlevideo URLs are bound to the egress that minted them.

## Architecture

Two Workers:

- **`worker.js`** (repo root, `sheem-youtube`) — the addon. `GET /stream` resolves a song to stream links; `GET /audio/<token>` serves audio.
- **`proxy/worker.js`** (`sheem-yt-proxy`) — the relay. Two jobs:
  - `GET|POST /?u=<encoded URL>` forwards InnerTube calls (search + player) to YouTube from Cloudflare egress, strips `cf-*` headers, and caches good JSON for an hour. Gated answers pass through uncached.
  - `GET /full/<token>` mints a fresh IOS_PRODUCER player answer and downloads the whole track in the same invocation (required — googlevideo binds URLs to the minting egress).

YouTube bot-gates the player endpoint per invocation (~35–45% of fresh calls get "Sign in to confirm you're not a bot"). The addon retries with backoff across several relay hostnames; each retry is a fresh relay invocation and a fresh gate draw. Good player answers are cached by the relay for an hour, so repeat plays skip the gate entirely.

## Deploy

```sh
# addon
wrangler deploy                 # repo root

# relay
cd proxy && wrangler deploy
```

### Required configuration

**Addon (`wrangler.toml` `[vars]`):**

- `AUDIO_RELAY` — comma-separated relay hostnames. Defaults to the built-in list if unset.

**Secrets (both Workers, same value):**

```sh
openssl rand -hex 32 | wrangler secret put AUDIO_SECRET        # repo root
openssl rand -hex 32 | wrangler secret put AUDIO_SECRET        # proxy/
```

`AUDIO_SECRET` keys the AES-GCM audio tokens. Both Workers must share it or `/audio` links won't open. (The code has a static fallback, but set the secret.)

### Relay hostnames

The relay needs **custom domains on zones other than the addon's `workers.dev` hostname** — a same-zone Worker-to-Worker fetch fails with Cloudflare error 1042. `proxy/wrangler.toml` declares five `custom_domain` routes.

Caution: a wildcard Workers route on a zone (e.g. `*.zone.dev/* -> some-worker`) shadows custom domains on that zone — requests never reach the relay. `heurica.dev` has such a wildcard (`*.heurica.dev/* -> heurica-sites`) and was removed from the relay list for this reason. Check `GET /zones/<id>/workers/routes` before adding a hostname.

## Files

- `worker.js` — the whole addon, one self-contained module.
- `proxy/worker.js` + `proxy/wrangler.toml` — the relay Worker.
- `sheem.json` — the store manifest.
- `server.js` — legacy Node server for the old VPS deployment (unused in the Worker-only setup).
- `index.html` — demo page.

## License

MIT
