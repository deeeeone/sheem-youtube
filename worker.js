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

/** Turn handlers into a web server: addon({...}).fetch(request) returns a Response. */
function addon({ manifest, stream, cache = {} }) {
	const age = (k, or) => `private, max-age=${cache[k] ?? or}`;
	const routes = {
		manifest: async () => reply({ sheem: PROTOCOL, ...manifest }, 200, age('manifest', 300)),
		stream: async (u) => reply({ streams: (await stream(wanted(u.searchParams))) ?? [] }, 200, age('stream', 0))
	};
	return {
		/** @param {Request} request */
		async fetch(request) {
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
				const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
				const route = last === 'manifest.json' ? routes.manifest : last === 'stream' ? routes.stream : null;
				if (route) return await route(url);
				return reply({ error: 'Not found' }, 404);
			} catch (e) {
				if (e instanceof Failed) return reply({ error: e.message }, e.status);
				console.error(e);
				return reply({ error: 'Something went wrong in this addon' }, 500);
			}
		}
	};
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
const CTX_ANDROID = { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US' } };
const CTX_IOS = { client: { clientName: 'IOS', clientVersion: '20.10.4', hl: 'en', gl: 'US', deviceModel: 'iPhone16,2', userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)', osName: 'iPhone', osVersion: '17.5.1.21F90' } };
const UA_IOS = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
const CTX_WEB = { client: { clientName: 'WEB', clientVersion: '2.20241201.01.00', hl: 'en', gl: 'US', clientScreen: 'EMBED' } };
const DEEZER = 'https://api.deezer.com';

/**
 * Optional relay for YouTube API calls. When globalThis.SHEEM_YT_RELAY is set
 * (a Cloudflare Worker forwarder), YouTube requests are routed through it so a
 * datacenter IP is not bot-detected by YouTube's player endpoint. Left unset on
 * Cloudflare Workers, where the egress IP is already clean.
 */
const yt = (url) => {
	const relay = globalThis.SHEEM_YT_RELAY;
	return relay ? `${relay.replace(/\/+$/, '')}/?u=${encodeURIComponent(url)}` : url;
};

async function postJson(url, body, ua = UA_ANDROID) {
	let res;
	try {
		res = await fetch(url, {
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
			signal: AbortSignal.timeout(10000)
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
async function ytSearch(query, limit = 10) {
	// Try music.youtube.com first, fall back to www.youtube.com if blocked.
	let data;
	try {
		data = await postJson('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
			context: CTX_WEB,
			query
		}, UA_WEB);
	} catch (e) {
		if (!(e instanceof Failed) || e.status !== 502) throw e;
		data = await postJson('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
			context: CTX_WEB,
			query
		}, UA_WEB);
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
async function findVideo(want) {
	const title = parse(want.title, want.artists).core;
	if (!title) return [];
	const queries = [[title, want.artists?.[0]].filter(Boolean).join(' '), title];
	for (const query of [...new Set(queries)]) {
		const found = match(want, await ytSearch(query));
		if (found.length) {
			const seen = new Set();
			return found.filter((v) => !seen.has(v.id) && seen.add(v.id));
		}
	}
	return [];
}

/** Every playable audio link for a YouTube video id, best quality first. */
async function streamLinks(id) {
	// YouTube's bot gate ("Sign in to confirm you're not a bot") answers per
	// egress window, so the player calls are fired in parallel waves: concurrent
	// relay trips land on different windows, and a second wave after a pause
	// catches the flip when a whole wave was gated. ANDROID answers best, IOS
	// is the fallback client.
	const player = (context, ua) => postJson(yt('https://www.youtube.com/youtubei/v1/player?prettyPrint=false'), { context, videoId: id }, ua);
	const hasFormats = (d) => (d?.streamingData?.adaptiveFormats ?? []).length > 0;
	let data;
	for (let round = 0; round < 2 && !hasFormats(data); round++) {
		if (round) await new Promise((resolve) => setTimeout(resolve, 2000));
		for (const answer of await Promise.allSettled([
			player(CTX_ANDROID, UA_ANDROID), player(CTX_ANDROID, UA_ANDROID),
			player(CTX_IOS, UA_IOS), player(CTX_IOS, UA_IOS)
		])) {
			if (answer.status !== 'fulfilled') continue;
			if (hasFormats(answer.value)) { data = answer.value; break; }
			data ??= answer.value; // keep the first complete answer as a fallback
		}
	}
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
		// Parse expire from URL if present.
		let expires = now + 3600;
		try {
			const exp = new URL(url).searchParams.get('expire');
			if (exp) expires = Math.min(Number(exp), now + 21600);
		} catch {}
		out.push({
			url,
			format,
			bitrate: Math.round((Number(f.bitrate) || 0) / 1000) || undefined,
			label: f.audioQuality ?? undefined,
			expires
		});
	}
	// Limit to reasonable number, prefer higher bitrates but keep container diversity.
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
	async stream(want) {
		// Fill gaps from the Deezer track first, so a bare Deezer id still finds a song.
		const w = await resolveWant(want);
		if (!w.title) return [];
		const videos = await findVideo(w);
		// Walk the ranked matches until one video's player answers with streams;
		// one gated or unavailable video should not sink the whole song.
		for (const video of videos) {
			const streams = await streamLinks(video.id);
			if (streams.length) return streams;
		}
		return [];
	}
});
