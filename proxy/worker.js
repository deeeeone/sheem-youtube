/**
 * Helper Worker for the Sheem YouTube addon.
 *
 * 1. Player relay   POST/GET /?u=<encoded YouTube API URL>
 *    Sends YouTube InnerTube player calls from Cloudflare's egress and caches
 *    good answers for an hour. Gated answers are returned as-is; the addon
 *    retries them as fresh invocations (each invocation gets a fresh egress
 *    connection and therefore a fresh chance past the bot gate).
 *
 * 2. Full audio     GET /full/<sealed token>
 *    YouTube's googlevideo URLs are bound to the egress that minted them, so
 *    this Worker mints the player answer and downloads the whole track in the
 *    same invocation. The addon caches the bytes and serves byte ranges itself.
 *    IOS_PRODUCER returns direct (unencrypted) audio URLs and needs no PO
 *    token, so full tracks stream past the 60 second limit of ANDROID/IOS.
 */

const AUDIO_SECRET_FALLBACK = 'sheem-youtube-audio-static-key-v1';
const MAX_AUDIO = 64 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['www.youtube.com', 'music.youtube.com']);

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

export default {
	async fetch(request, env = {}) {
		const url = new URL(request.url);
		const full = /^\/full\/([^/]+)$/.exec(url.pathname);
		if (full) return serveFull(decodeURIComponent(full[1]), env);
		if (url.pathname !== '/') return new Response('not found', { status: 404 });
		const target = url.searchParams.get('u');
		if (!target) return new Response('missing ?u= target URL', { status: 400 });
		let parsed;
		try {
			parsed = new URL(target);
		} catch {
			return new Response('invalid target URL', { status: 400 });
		}
		if (!ALLOWED_HOSTS.has(parsed.hostname)) return new Response('target host not allowed', { status: 403 });
		if (request.method !== 'GET' && request.method !== 'POST') return new Response('method not allowed', { status: 405 });

		const headers = new Headers(request.headers);
		// Drop hop-by-hop headers and Cloudflare's internal request metadata so
		// only the caller's intended YouTube headers reach YouTube (forwarding
		// cf-worker / cf-connecting-ip gets the player answer bot-gated).
		for (const h of ['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'accept-encoding', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'true-client-ip', 'cdn-loop', 'forwarded', 'via']) {
			headers.delete(h);
		}
		for (const h of [...headers.keys()]) {
			if (h.startsWith('cf-')) headers.delete(h);
		}
		const init = { method: request.method, headers, redirect: 'follow' };
		if (request.method !== 'GET') init.body = await request.arrayBuffer();

		// Cache key: the target URL plus the request body, so different songs
		// and clients do not collide. The version prefix orphans old entries
		// after a relay change.
		const bodyText = init.body ? new TextDecoder().decode(init.body) : '';
		const cacheKey = new Request(new URL(`/__cache/v2/${await hash(parsed.toString() + bodyText)}`, request.url));
		let cacheState = 'MISS';
		try {
			const cached = await caches.default.match(cacheKey);
			if (cached) {
				cacheState = 'HIT';
				const hit = new Response(cached.body, cached);
				hit.headers.set('x-cache', 'HIT');
				hit.headers.set('x-colo', request.cf?.colo ?? '?');
				return hit;
			}
		} catch {}

		let upstream;
		try {
			upstream = await fetch(parsed.toString(), { ...init, signal: AbortSignal.timeout(15000) });
		} catch {
			return jsonError('upstream unavailable', 502);
		}
		const body = await upstream.arrayBuffer();
		const resp = new Response(body, {
			status: upstream.status,
			statusText: upstream.statusText,
			headers: upstream.headers
		});
		// Keep good answers for the next hour so repeat plays skip the gate;
		// gated answers are not worth caching.
		if (resp.ok && !isBotGated(body)) {
			resp.headers.set('cache-control', 'public, max-age=3600');
			try {
				await caches.default.put(cacheKey, resp.clone());
				cacheState = 'PUT';
			} catch {}
		}
		resp.headers.set('x-cache', cacheState);
		resp.headers.set('x-colo', request.cf?.colo ?? '?');
		return resp;
	}
};

/* ---- Full audio download ---- */

async function serveFull(token, env) {
	const payload = await openAudio(token, env?.AUDIO_SECRET);
	if (!payload?.v || !payload?.i) return jsonError('invalid token', 403);
	if (payload.e && payload.e < Math.floor(Date.now() / 1000)) return jsonError('expired', 403);

	const answer = await mintPlayer(payload.v);
	if (!answer) return jsonError('gated', 502);
	const format = (answer.streamingData?.adaptiveFormats ?? [])
		.find((f) => Number(f.itag) === Number(payload.i) && f.url);
	if (!format) return jsonError('no format', 502);

	let upstream;
	try {
		// Open-ended Range works; a plain GET without Range stalls on googlevideo.
		upstream = await fetch(format.url, {
			headers: { 'User-Agent': IOS_PRODUCER_UA, Accept: '*/*', Range: 'bytes=0-' },
			redirect: 'follow',
			signal: AbortSignal.timeout(25000)
		});
	} catch {
		return jsonError('fetch failed', 502);
	}
	if (upstream.status !== 200 && upstream.status !== 206) {
		await upstream.arrayBuffer().catch(() => {});
		return jsonError(`upstream ${upstream.status}`, 502);
	}
	let bytes;
	try {
		bytes = new Uint8Array(await upstream.arrayBuffer());
	} catch {
		return jsonError('fetch interrupted', 502);
	}
	const expected = Number(format.contentLength);
	if (!bytes.length || bytes.length > MAX_AUDIO) return jsonError('bad audio size', 502);
	if (Number.isFinite(expected) && expected > 0 && bytes.length !== expected) return jsonError('truncated', 502);
	const mime = String(format.mimeType || 'audio/mp4').split(';')[0].trim() || 'audio/mp4';
	return new Response(bytes, {
		status: 200,
		headers: {
			'content-type': mime,
			'content-length': String(bytes.length),
			'cache-control': 'no-store'
		}
	});
}

/** Player calls with the no-PO-token IOS_PRODUCER client. Retries the
 *  bot-gated answer a few times inside one invocation: each attempt is a
 *  fresh HTTPS connection to YouTube, so it gets a fresh gate draw without
 *  multiplying relay traffic. */
async function mintPlayer(videoId) {
	for (let attempt = 0; attempt < 4; attempt++) {
		if (attempt) await new Promise((r) => setTimeout(r, 50));
		const answer = await mintPlayerOnce(videoId);
		if (answer) return answer;
	}
	return null;
}

async function mintPlayerOnce(videoId) {
	const query = new URLSearchParams({
		prettyPrint: 'false',
		videoId,
		contentCheckOk: 'true',
		racyCheckOk: 'true'
	});
	const body = {
		context: { client: { ...IOS_PRODUCER_CLIENT, hl: 'en', gl: 'US', timeZone: 'UTC', utcOffsetMinutes: 0 } },
		videoId,
		contentCheckOk: true,
		racyCheckOk: true,
		playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }
	};
	let res;
	try {
		res = await fetch('https://www.youtube.com/youtubei/v1/player?' + query.toString(), {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: '*/*',
				'Accept-Language': 'en-US,en;q=0.9',
				'User-Agent': IOS_PRODUCER_UA,
				Origin: 'https://www.youtube.com',
				'X-YouTube-Client-Name': '92',
				'X-YouTube-Client-Version': IOS_PRODUCER_CLIENT.clientVersion
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(10000)
		});
	} catch {
		return null;
	}
	if (!res.ok) {
		await res.arrayBuffer().catch(() => {});
		return null;
	}
	const data = await res.json().catch(() => null);
	return (data?.streamingData?.adaptiveFormats ?? []).some((f) => f?.url) ? data : null;
}

/* ---- Sealed token + small helpers ---- */

function b64uDecode(s) {
	const norm = s.replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function openAudio(token, secret) {
	try {
		const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret || AUDIO_SECRET_FALLBACK));
		const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
		const buf = b64uDecode(token);
		if (buf.length < 30) return null;
		const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, key, buf.subarray(12));
		return JSON.parse(new TextDecoder().decode(pt));
	} catch {
		return null;
	}
}

function jsonError(error, status) {
	return new Response(JSON.stringify({ error }), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
	});
}

/** True when an InnerTube JSON answer looks like YouTube's bot gate. */
function isBotGated(body) {
	try {
		const data = JSON.parse(new TextDecoder().decode(body));
		const status = data?.playabilityStatus?.status;
		return status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE';
	} catch {
		return false;
	}
}

/** Short stable hex hash for cache keys. */
async function hash(text) {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}
