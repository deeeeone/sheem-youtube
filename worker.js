/**
 * YouTube for Sheem - plays tracks from YouTube Music, matched by Deezer track.
 * Given a song from Sheem (Deezer id, title, artist), it searches YouTube Music,
 * picks the same recording, and returns its playable audio links, best first.
 *
 * The routing and matching below are adapted from the Sheem addon kit
 * (MIT License, Copyright (c) 2026 The Sheem authors), kept inline so this
 * single file is the whole addon and can be read on its own.
 */

const PROTOCOL = 1;
const HEADERS = { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
	status,
	headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }
});

/** Throw this from a handler to answer with a status, e.g. new Failed(401, 'Wrong password'). */
class Failed extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Read the song Sheem is asking about. */
function wanted(q) {
	return {
		id: q.get('id') || undefined,
		isrc: q.get('isrc')?.toUpperCase() || undefined,
		deezer: q.get('deezer') || undefined,
		title: q.get('title') ?? '',
		artists: q.getAll('artist').filter(Boolean),
		album: q.get('album') || undefined,
		duration: number(q.get('duration')),
		track: number(q.get('track')),
		disc: number(q.get('disc')),
		year: number(q.get('year')),
		explicit: q.has('explicit') ? q.get('explicit') === '1' : undefined
	};
}

/** Turn handlers into a web server: addon({...}).fetch(request, env) returns a Response. */
function addon({ manifest, stream, cache = {} }) {
	const age = (k, or) => `private, max-age=${cache[k] ?? or}`;
	const routes = {
		manifest: async () => reply({ sheem: PROTOCOL, ...manifest }, 200, age('manifest', 300)),
		stream: async (u, request, env) => {
			try {
				return reply({ streams: (await stream(wanted(u.searchParams), u, env)) ?? [] }, 200, age('stream', 0));
			} catch (e) {
				if (e instanceof Failed) return reply({ error: e.message }, e.status);
				console.error(e);
				return reply({ error: 'Something went wrong in this addon' }, 500);
			}
		},
		// Opaque audio link: /audio/<sealed token>. The token hides the video id and
		// format, and playback is locked to the Sheem music web app.
		audio: async (u, request, env, ctx) => {
			if (!allowedReferrer(request)) return reply({ error: 'Forbidden referrer' }, 403);
			const token = u.pathname.split('/').filter(Boolean).at(-1) ?? '';
			const payload = await openAudio(token, env?.AUDIO_SECRET);
			if (!payload?.v || !payload?.i) return reply({ error: 'Invalid audio link' }, 403);
			if (payload.e && payload.e < Math.floor(Date.now() / 1000)) return reply({ error: 'Audio link expired' }, 403);
			return serveAudio(request, u, payload, env);
		}
	};
	return {
		/** @param {Request} request */
		async fetch(request, env = {}, ctx = null) {
			if (request.method === 'OPTIONS') {
				return new Response(null, {
					status: 204,
					headers: {
						...HEADERS,
						'access-control-allow-methods': 'GET',
						'access-control-allow-headers': '*',
						'access-control-allow-private-network': 'true',
						'access-control-max-age': '86400'
					}
				});
			}
			if (request.method !== 'GET') return reply({ error: 'Only GET' }, 405);
			const url = new URL(request.url);
			try {
				const segs = url.pathname.split('/').filter(Boolean);
				const last = segs.at(-1) ?? '';
				const route = last === 'manifest.json' ? routes.manifest
					: last === 'stream' ? routes.stream
					: segs[0] === 'audio' ? routes.audio : null;
				if (route) return await route(url, request, env, ctx);
				return reply({ error: 'Not found' }, 404);
			} catch (e) {
				if (e instanceof Failed) return reply({ error: e.message }, e.status);
				console.error(e);
				return reply({ error: 'Something went wrong in this addon' }, 500);
			}
		}
	};
}

/* ---- Opaque audio links (AES-GCM sealed tokens; shared with the relay/VPS) ---- */

const AUDIO_SECRET_FALLBACK = 'sheem-youtube-audio-static-key-v1';
const encoder = new TextEncoder();

function b64uEncode(bytes) {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(s) {
	const norm = s.replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function audioKey(secret) {
	const raw = await crypto.subtle.digest('SHA-256', encoder.encode(secret || AUDIO_SECRET_FALLBACK));
	return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sealAudio(payload, secret) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await audioKey(secret), encoder.encode(JSON.stringify(payload))));
	const out = new Uint8Array(12 + ct.length);
	out.set(iv);
	out.set(ct, 12);
	return b64uEncode(out);
}

async function openAudio(token, secret) {
	try {
		const buf = b64uDecode(token);
		if (buf.length < 30) return null;
		const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, await audioKey(secret), buf.subarray(12));
		return JSON.parse(new TextDecoder().decode(pt));
	} catch {
		return null;
	}
}

function audioCors() {
	return {
		'access-control-allow-origin': 'https://music.sheem.co',
		'access-control-expose-headers': 'content-length, content-range, accept-ranges',
		'x-content-type-options': 'nosniff'
	};
}

/** Browsers must come from the Sheem music app; native clients without a referrer pass. */
function allowedReferrer(request) {
	const ref = request.headers.get('referer') || request.headers.get('origin');
	if (ref) {
		try {
			return new URL(ref).hostname.toLowerCase() === 'music.sheem.co';
		} catch {
			return false;
		}
	}
	const ua = request.headers.get('user-agent') || '';
	return !/mozilla|chrome|safari|firefox|edg\/|applewebkit/i.test(ua);
}

/* ---- Audio serving: full-track download via the relay, cached and ranged ---- */

const AUDIO_CACHE_TTL = 21600;
const AUDIO_RELAY = 'https://yt-relay.sheem.co';
const AUDIO_RELAYS = [
	'https://yt-relay.sheem.co',
	'https://yt-relay.cachehound.app',
	'https://yt-relay.mirrage.app',
	'https://yt-relay.youknowi.cyou',
	'https://yt-relay.epsteinanddiddy.party'
];
const AUDIO_MAX_BYTES = 64 * 1024 * 1024;
const AUDIO_TRIES = 12;

// Relay hostnames come from a comma-separated AUDIO_RELAY env var (or the
// built-in list). Requests cycle through several custom domains, on zones
// other than the addon's workers.dev hostname: a same-zone fetch fails with
// Cloudflare error 1042, and each fresh host/connection gets a new egress
// chance past YouTube's bot gate.
function relayHosts(env) {
	const configured = String(env?.AUDIO_RELAY || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
	return configured.length ? configured : AUDIO_RELAYS;
}
let relayTurn = 0;

function relayFetch(env, path, init = {}) {
	const hosts = relayHosts(env);
	const base = hosts[relayTurn++ % hosts.length];
	return fetch(`${base || AUDIO_RELAY}${path}`, init);
}

function audioHeaders(contentType, cacheState, extra = {}) {
	return {
		...audioCors(),
		'content-type': contentType,
		'accept-ranges': 'bytes',
		'cache-control': `public, max-age=${AUDIO_CACHE_TTL}`,
		'x-audio-cache': cacheState,
		...extra
	};
}

/** Parse a single "bytes=start-end" range against a known size. */
function parseRange(header, size) {
	if (!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === '' && m[2] === '')) return null;
	let start, end;
	if (m[1] === '') {
		const suffix = Number(m[2]);
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
	}
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true };
	return { start, end };
}

function rangeResponse(request, bytes, contentType, cacheState) {
	const size = bytes.length;
	const range = parseRange(request.headers.get('range'), size);
	if (range?.invalid) {
		return new Response(null, {
			status: 416,
			headers: { ...audioHeaders(contentType, cacheState), 'content-range': `bytes */${size}` }
		});
	}
	if (range) {
		const slice = bytes.subarray(range.start, range.end + 1);
		return new Response(slice, {
			status: 206,
			headers: audioHeaders(contentType, cacheState, {
				'content-length': String(slice.length),
				'content-range': `bytes ${range.start}-${range.end}/${size}`
			})
		});
	}
	return new Response(bytes, {
		status: 200,
		headers: audioHeaders(contentType, cacheState, { 'content-length': String(size) })
	});
}

/** Fetch the whole track from the relay; each try is a fresh relay invocation. */
async function fetchAudio(env, token) {
	for (let attempt = 0; attempt < AUDIO_TRIES; attempt++) {
		if (attempt) await new Promise((resolve) => setTimeout(resolve, Math.min(500, 40 + attempt * 40) + Math.random() * 80));
		let res;
		try {
			res = await relayFetch(env, `/full/${encodeURIComponent(token)}`, {
				headers: { Accept: '*/*' },
				signal: AbortSignal.timeout(30000)
			});
		} catch {
			continue;
		}
		if (res.ok) {
			try {
				const bytes = new Uint8Array(await res.arrayBuffer());
				const contentType = res.headers.get('content-type') || 'audio/mp4';
				if (bytes.length && bytes.length <= AUDIO_MAX_BYTES) return { bytes, contentType };
			} catch {}
			continue;
		}
		await res.arrayBuffer().catch(() => {});
		// 502 means gated or a flaky upstream fetch; anything else is final.
		if (res.status !== 502) return null;
	}
	return null;
}

// Concurrent range requests for the same cold track share one download in this isolate.
const audioDownloads = new Map();

async function serveAudio(request, u, payload, env) {
	const cache = globalThis.caches?.default;
	const cacheUrl = new URL(`/__audio-cache/v2/${encodeURIComponent(payload.v)}/${encodeURIComponent(payload.i)}`, u.origin).toString();
	const cacheKey = cache ? new Request(cacheUrl) : null;
	if (cache && cacheKey) {
		try {
			const hit = await cache.match(cacheKey);
			if (hit) {
				const bytes = new Uint8Array(await hit.arrayBuffer());
				return rangeResponse(request, bytes, hit.headers.get('content-type') || 'audio/mp4', 'HIT');
			}
		} catch {}
	}
	const token = u.pathname.split('/').filter(Boolean).at(-1) ?? '';
	let pending = audioDownloads.get(cacheUrl);
	if (!pending) {
		pending = fetchAudio(env, token).finally(() => audioDownloads.delete(cacheUrl));
		audioDownloads.set(cacheUrl, pending);
	}
	const track = await pending;
	if (!track) return reply({ error: 'Audio not available right now' }, 502);
	if (cache && cacheKey) {
		try {
			await cache.put(cacheKey, new Response(track.bytes, {
				status: 200,
				headers: {
					'content-type': track.contentType,
					'content-length': String(track.bytes.length),
					'cache-control': `public, max-age=${AUDIO_CACHE_TTL}`
				}
			}));
		} catch {}
	}
	return rangeResponse(request, track.bytes, track.contentType, 'MISS');
}

/* ---- Matching, adapted from the Sheem addon kit (MIT, Copyright (c) 2026 The Sheem authors). ---- */

/** Letters and digits only, no accents, lower case. Works for any script. */
const plain = (s) => (s ?? '')
	.normalize('NFKD')
	.replace(/\p{M}/gu, '')
	.toLowerCase()
	.replace(/&/g, ' and ')
	.replace(/['\p{Pf}`]/gu, '')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

// Words that make it a different recording, so both sides must agree on them.
const VERSIONS = {
	live: /\blive\b/,
	remix: /\b(re)?mix(ed)?\b/,
	acoustic: /\bacoustic\b/,
	instrumental: /\binstrumental\b/,
	karaoke: /\bkaraoke\b/,
	demo: /\bdemo\b/,
	slowed: /\bslowed\b/,
	sped: /\b(sped|speed) up\b/,
	cover: /\bcover\b/,
	acapella: /\ba ?cappella\b|\bacapella\b/,
	orchestral: /\borchestral\b/
};
const NOISE = new RegExp(
	'\\b(feat|ft|featuring|with|remaster(ed)?|deluxe|expanded|anniversary|explicit|clean|bonus' +
	'|album version|single version|original mix|stereo|mono|from|official|lyrics|visualizer)\\b',
	'i'
);

const people = (list) => new Set((list ?? [])
	.flatMap((a) => [a, ...a.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?|\bx\b|\band\b)\s*/i)])
	.map(plain)
	.filter(Boolean));

/** Drop a leading "Artist - " / "Artist " prefix when it matches a wanted artist. */
function stripArtist(title, artists) {
	// YouTube titles are often "Artist1, Artist2 - Title". Split on the last " - "
	// and check whether the left side is made of wanted artists.
	const dash = title.lastIndexOf(' - ');
	if (dash > 0) {
		const left = title.slice(0, dash);
		const right = title.slice(dash + 3);
		const leftPeople = people([left]);
		const wantPeople = people(artists);
		// If every wanted artist appears on the left, the right side is the title.
		if (wantPeople.size && [...wantPeople].every((a) => leftPeople.has(a))) {
			return right;
		}
		// If the left side is a subset of wanted artists, still strip it.
		if (leftPeople.size && [...leftPeople].every((a) => wantPeople.has(a))) {
			return right;
		}
	}
	// Fallback: strip a single leading artist name.
	const t = plain(title);
	for (const a of artists ?? []) {
		const p = plain(a);
		if (!p || p === t) continue;
		const m = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[^\\p{L}\\p{N}]|$)', 'u').exec(t);
		if (m) return title.slice(m[0].length).trim();
	}
	return title;
}

/** Split a title into its core and what kind of version it is. */
function parse(title, wantArtists = []) {
	const extra = [];
	// Pull parenthetical noise ("(Official Video)", "(Lyrics)") out of the core.
	let core = (title ?? '').replace(/\s*[([]([^)\]]*)[)\]]/g, (all, inner) => {
		const p = plain(inner);
		if (NOISE.test(inner) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(inner);
			return ' ';
		}
		return all;
	});
	// Drop "ft. X" / "feat. X" tails first so the dash-tail check below only
	// sees the song title, not the featured artist.
	core = core.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
	// Drop trailing "- Something" chunks that are noise or a version tag.
	core = core.replace(/\s+-\s+([^-]+)$/, (all, tail) => {
		const p = plain(tail);
		if (NOISE.test(tail) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(tail);
			return '';
		}
		return all;
	});
	// YouTube titles often lead with the artist ("Artist - Title"); drop that
	// prefix when it matches a wanted artist so only the song title remains.
	core = stripArtist(core, wantArtists);
	const tail = plain(extra.join(' ')).replace(/\boriginal mix\b/, '');
	return {
		core: plain(core) || plain(title),
		versions: Object.keys(VERSIONS).filter((k) => VERSIONS[k].test(tail)).join()
	};
}

/**
 * Pick the candidate that is the same recording, or null. An ISRC match wins outright;
 * otherwise title, version, artist and length must all agree.
 */
function match(want, candidates) {
	const code = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
	if (want.isrc) {
		const hit = candidates.find((c) => [c.isrc].flat().some((x) => x && code(x) === code(want.isrc)));
		if (hit) return [hit];
	}
	const w = parse(want.title, want.artists), who = people(want.artists), album = parse(want.album).core;
	// YouTube videos often run longer than the studio track (intros, outros),
	// so the duration window is wider than for a pure audio catalog.
	const maxOff = want.duration ? Math.max(8, want.duration * 0.12) : null;
	const ranked = [];
	for (const c of candidates) {
		const p = parse(c.title, want.artists);
		if (!w.core || p.versions !== w.versions) continue;
		// Exact core match, or the want core is a prefix of the candidate core
		// (YouTube adds subtitle tags like "(Brown Skin like Eva)" after the title).
		const coreMatch = p.core === w.core
			|| (w.core.length >= 4 && p.core.startsWith(w.core + ' '))
			|| (p.core.length >= 4 && w.core.startsWith(p.core + ' '));
		if (!coreMatch) continue;
		// Channel names often carry the artist plus a suffix ("Queen Official",
		// "TheKillersMusic"), so a substring either way counts as the same person.
		if (who.size && ![...people(c.artists)].some((a) => [...who].some((w) => {
			const x = a.replace(/\s+/g, ''), y = w.replace(/\s+/g, '');
			return x.includes(y) || y.includes(x);
		}))) continue;
		const off = want.duration && c.duration ? Math.abs(want.duration - c.duration) : null;
		if (off !== null && maxOff !== null && off > maxOff) continue;
		const score = 1
			+ (album && parse(c.album).core === album ? 3 : 0)
			+ (off === null ? 0 : Math.max(0, 2 - off / 8))
			+ (plain(c.title) === plain(want.title) ? 1 : 0)
			+ (p.core === w.core ? 2 : 0); // prefer exact core matches
		ranked.push({ c, score });
	}
	// Best first. The stream handler walks the list until one video plays, so
	// a single gated or unavailable video does not sink the whole song.
	ranked.sort((a, b) => b.score - a.score);
	return ranked.slice(0, 3).map((r) => r.c);
}

/* ---- YouTube Music / YouTube InnerTube ---- */

const UA_ANDROID = 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip';
const UA_WEB = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CTX_WEB = { client: { clientName: 'WEB', clientVersion: '2.20241201.01.00', hl: 'en', gl: 'US', clientScreen: 'EMBED' } };
const DEEZER = 'https://api.deezer.com';

// IOS_PRODUCER returns direct audio URLs (itags 139/140) without a PO token
// or the 60 second cap that YouTube puts on ANDROID/IOS streams.
const IOS_PRODUCER_UA = 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const IOS_PRODUCER_CLIENT = {
	clientName: 'IOS_PRODUCER',
	clientVersion: '0.147.945',
	deviceMake: 'Apple',
	deviceModel: 'iPhone16,2',
	userAgent: IOS_PRODUCER_UA,
	osName: 'iPhone',
	osVersion: '18.3.2.22D82'
};

async function postJson(url, body, ua = UA_ANDROID, env = {}) {
	let res;
	try {
		res = await relayFetch(env, `/?u=${encodeURIComponent(url)}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': ua,
				'Accept': '*/*',
				'Accept-Language': 'en-US,en;q=0.9',
				'Origin': 'https://music.youtube.com',
				'Referer': 'https://music.youtube.com/',
				// The consent cookie marks the request as a real user session and
				// keeps YouTube's bot gate off the player answers.
				'Cookie': 'SOCS=CAI',
				'X-YouTube-Client-Name': 'ANDROID',
				'X-YouTube-Client-Version': '20.10.38'
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(15000)
		});
	} catch {
		throw new Failed(502, 'YouTube did not answer');
	}
	if (!res.ok) throw new Failed(502, `YouTube answered ${res.status}`);
	return res.json();
}

async function getJson(url, ttl = 600) {
	const cache = globalThis.caches?.default;
	const key = new Request(url);
	try {
		const hit = await cache.match(key);
		if (hit) return await hit.json();
	} catch {}
	let res;
	try {
		res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA_WEB }, signal: AbortSignal.timeout(8000) });
	} catch {
		throw new Failed(502, 'Deezer did not answer');
	}
	if (!res.ok) throw new Failed(502, `Deezer answered ${res.status}`);
	const body = await res.json();
	if (ttl > 0) {
		try {
			await cache.put(key, new Response(JSON.stringify(body), {
				headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` }
			}));
		} catch {}
	}
	return body;
}

/** Search YouTube Music and shape the results as candidates for `match`. */
async function ytSearch(query, env = {}, limit = 10) {
	// Try music.youtube.com first, fall back to www.youtube.com if blocked.
	let data;
	try {
		data = await postJson('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
			context: CTX_WEB,
			query
		}, UA_WEB, env);
	} catch (e) {
		if (!(e instanceof Failed) || e.status !== 502) throw e;
		data = await postJson('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
			context: CTX_WEB,
			query
		}, UA_WEB, env);
	}
	const vids = [];
	const walk = (node) => {
		if (!node) return;
		if (typeof node === 'object') {
			if (node.videoRenderer) {
				const v = node.videoRenderer;
				const title = (v.title?.runs ?? []).map((r) => r.text).join('');
				// Artists come from the channel/owner text, not the subtitle.
				const artistText = v.shortBylineText ?? v.ownerText ?? v.longBylineText;
				const artists = (artistText?.runs ?? []).map((r) => r.text).filter(Boolean);
				const length = v.lengthText?.simpleText ?? '';
				vids.push({
					id: String(v.videoId),
					title,
					artists,
					duration: length ? Math.round(parseFloat(length.split(':').reduce((a, b) => a * 60 + parseFloat(b), 0))) : undefined
				});
			}
			for (const val of Object.values(node)) walk(val);
		} else if (Array.isArray(node)) {
			for (const item of node) walk(item);
		}
	};
	walk(data);
	return vids.slice(0, limit);
}

/** Fill the fields Sheem did not send from the Deezer track. */
async function resolveWant(want) {
	if (!want.deezer) return want;
	const dz = await getJson(`${DEEZER}/track/${encodeURIComponent(want.deezer)}`, 3600).catch(() => null);
	if (!dz || dz.error) return want;
	return {
		...want,
		title: want.title || dz.title || '',
		artists: want.artists?.length ? want.artists : [dz.artist?.name].filter(Boolean),
		album: want.album || dz.album?.title,
		duration: want.duration || dz.duration,
		isrc: want.isrc || dz.isrc
	};
}

/** Find the YouTube videos that are the same recording, best first. */
async function findVideo(want, env = {}) {
	const title = parse(want.title, want.artists).core;
	if (!title) return [];
	const queries = [[title, want.artists?.[0]].filter(Boolean).join(' '), title];
	for (const query of [...new Set(queries)]) {
		const found = match(want, await ytSearch(query, env));
		if (found.length) {
			const seen = new Set();
			return found.filter((v) => !seen.has(v.id) && seen.add(v.id));
		}
	}
	return [];
}

/** Every playable audio link for a YouTube video id, best quality first. */
async function streamLinks(id, env) {
	const target = 'https://www.youtube.com/youtubei/v1/player?' + new URLSearchParams({
		prettyPrint: 'false',
		videoId: id,
		contentCheckOk: 'true',
		racyCheckOk: 'true'
	});
	const body = {
		context: { client: { ...IOS_PRODUCER_CLIENT, hl: 'en', gl: 'US', timeZone: 'UTC', utcOffsetMinutes: 0 } },
		videoId: id,
		contentCheckOk: true,
		racyCheckOk: true,
		playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }
	};
	// The Origin/Referer pair and the consent cookie matter: with only
	// Origin the player answer is gated far more often, and without the
	// cookie it is gated at all.
	const headers = {
		'Content-Type': 'application/json',
		Accept: '*/*',
		'Accept-Language': 'en-US,en;q=0.9',
		'User-Agent': IOS_PRODUCER_UA,
		Origin: 'https://www.youtube.com',
		Referer: 'https://www.youtube.com/',
		Cookie: 'SOCS=CAI',
		'X-YouTube-Client-Name': '92',
		'X-YouTube-Client-Version': IOS_PRODUCER_CLIENT.clientVersion
	};
	// YouTube's bot gate answers per egress window ("Sign in to confirm you're
	// not a bot"). Each retry is a fresh relay invocation, so it gets a new
	// egress connection and a new chance past the gate. Good answers are cached
	// by the relay for an hour.
	const gated = (data) => data?.playabilityStatus?.status === 'LOGIN_REQUIRED'
		&& /not a bot/i.test(String(data?.playabilityStatus?.reason || ''));
	let data;
	// YouTube answers each fresh relay invocation independently (about two
	// thirds get through the bot gate), so give a song more attempts than the
	// cache TTL and keep moving across the relay hosts.
	for (let attempt = 0; attempt < 18; attempt++) {
		// Back off and jitter: the bot gate fails in correlated windows, so
		// spreading ~18 tries over a few seconds beats 18 tries in half a
		// second that all share the same bad draw.
		if (attempt) await new Promise((resolve) => setTimeout(resolve, Math.min(400, 30 + attempt * 20) + Math.random() * 60));
		let res;
		try {
			res = await relayFetch(env, `/?u=${encodeURIComponent(target)}`, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(15000)
			});
		} catch {
			continue;
		}
		if (!res.ok) {
			await res.arrayBuffer().catch(() => {});
			// A 4xx from the relay means a broken host or route, not an
			// unavailable video: keep retrying on the next relay host.
			continue;
		}
		data = await res.json().catch(() => null);
		const audioN = (data?.streamingData?.adaptiveFormats ?? []).filter((f) => f?.url && (f.mimeType ?? '').includes('audio')).length;
		if (audioN) break;
		if (data && !gated(data)) return []; // this video itself is unavailable
		data = null;
	}
	if (!data) return [];
	const formats = data?.streamingData?.adaptiveFormats ?? [];
	const audio = formats.filter((f) => f?.url && (f.mimeType ?? '').includes('audio'));
	// Deduplicate by itag+container, keep highest bitrate.
	const best = new Map();
	for (const f of audio) {
		const mime = (f.mimeType ?? '').split(';')[0].trim();
		const key = `${f.itag}:${mime}`;
		if (!best.has(key) || (f.bitrate ?? 0) > (best.get(key).bitrate ?? 0)) best.set(key, f);
	}
	const rows = [...best.values()].sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
	const out = [], seen = new Set(), now = Math.floor(Date.now() / 1000);
	for (const f of rows) {
		const url = f.url;
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const mime = (f.mimeType ?? '').split(';')[0].trim();
		const format = mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'mp4' : 'audio';
		out.push({
			url,
			itag: f.itag,
			format,
			bitrate: Math.round((Number(f.bitrate) || 0) / 1000) || undefined,
			label: f.audioQuality ?? undefined,
			expires: now + 21600
		});
	}
	return out.slice(0, 12);
}

export default addon({
	manifest: {
		id: 'com.deeeeone.youtube',
		name: 'YouTube',
		version: '1.0.0',
		description: 'Play songs from YouTube Music, matched by Deezer track',
		resources: ['stream']
	},
	async stream(want, url, env) {
		// Fill gaps from the Deezer track first, so a bare Deezer id still finds a song.
		const w = await resolveWant(want);
		if (!w.title) return [];
		const videos = await findVideo(w, env);
		// Walk the ranked matches until one video's player answers with streams;
		// one gated or unavailable video should not sink the whole song.
		for (const video of videos) {
			const streams = await streamLinks(video.id, env);
			if (streams.length) {
				const host = url?.host || 'sheem-youtube.streamflix-one.workers.dev';
				const out = [];
				for (const s of streams) {
					// Seal the video id and itag into an opaque link; the client never
					// sees the YouTube CDN or any query string it could tamper with.
					const token = await sealAudio({ v: video.id, i: s.itag, e: s.expires }, env?.AUDIO_SECRET);
					out.push({
						url: `https://${host}/audio/${token}`,
						format: s.format,
						bitrate: s.bitrate,
						label: s.label,
						expires: s.expires
					});
				}
				return out;
			}
		}
		return [];
	}
});
