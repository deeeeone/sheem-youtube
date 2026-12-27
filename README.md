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

## Deploy

This is a Cloudflare Worker. To run it yourself:

```sh
npm install -g wrangler
wrangler deploy
```

Or paste `worker.js` into the Cloudflare dashboard as a new Worker.

## License

MIT
