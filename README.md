# Sheem YouTube

A [Sheem](https://sheem.co) addon that finds songs on YouTube Music and returns playable audio stream links, best quality first.

## How it works

Sheem sends the addon a song (Deezer id, title, artist, album, duration). The addon:

1. Fills in missing details from the Deezer API when a `deezer` id is given.
2. Searches YouTube Music via the InnerTube API and picks the video that is the same recording.
3. Asks YouTube for the video's adaptive audio formats and returns every playable link, sorted by bitrate.

It returns up to a dozen streams per song — Opus in WebM, AAC in MP4, from ~30 kbps up to ~390 kbps where YouTube offers a high-quality track.

## Files

- `worker.js` — the whole addon, one self-contained module.
- `sheem.json` — the store manifest.
- `server.js` — a plain Node server that runs the addon on a VPS (small cluster, in-memory cache shim for the Cache API).
- `proxy/` — an optional Cloudflare Worker relay for YouTube's bot-gated player endpoint.

## Deploy

**Cloudflare Worker.** `wrangler deploy` at the root, or paste `worker.js` into the dashboard as a new Worker.

**VPS (Node).** Copy `worker.js`, `server.js` and `package.json` to the server, then run it behind nginx as a systemd service:

```ini
# /etc/systemd/system/sheem-youtube.service
[Unit]
Description=Sheem YouTube addon (Node server behind nginx)
After=network.target

[Service]
WorkingDirectory=/opt/sheem-youtube
ExecStart=/usr/bin/node server.js
Environment=PORT=8095
Environment=YT_RELAY=https://sheem-yt-proxy.streamflix-one.workers.dev
Restart=always

[Install]
WantedBy=multi-user.target
```

`server.js` listens on `PORT` (default 8095) and hands every request to the addon's `fetch()`. Point an nginx server block at `127.0.0.1:PORT` with your hostname.

### The relay

YouTube bot-detects datacenter IPs on its player endpoint ("Sign in to confirm
you're not a bot"), so stream links can come back empty from a VPS. Set
`YT_RELAY` to a forward relay Worker (`proxy/`): the addon then routes only the
player calls through it, where Cloudflare's high-reputation egress gets past
the gate. The relay retries gated answers, caches good ones for an hour, and
the addon falls back through ranked video matches when one video's player
answer is gated or unavailable. On Cloudflare Workers the egress is already
clean, so `YT_RELAY` can be left unset.

## License

MIT
