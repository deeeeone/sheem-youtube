/**
 * Tiny forward relay for the Sheem YouTube addon.
 *
 * The addon runs on a VPS whose datacenter IP YouTube bot-detects on its
 * player endpoint ("Sign in to confirm you're not a bot"). Cloudflare's
 * egress IPs are high-reputation, so routing the player call through this
 * Worker gets stream links back.
 *
 * Usage: POST/GET  https://sheem-yt-proxy.<sub>.workers.dev/?u=<encoded target URL>
 * The target's method, body and headers are forwarded; the response is returned.
 * Successful JSON answers are cached for an hour, so repeat plays of the
 * same song never touch YouTube's flaky bot gate again.
 */
export default {
	async fetch(request) {
		const target = new URL(request.url).searchParams.get('u');
		if (!target) return new Response('missing ?u= target URL', { status: 400 });

		let parsed;
		try {
			parsed = new URL(target);
		} catch {
			return new Response('invalid target URL', { status: 400 });
		}

		const headers = new Headers(request.headers);
		// Drop hop-by-hop / target-incorrect headers before forwarding.
		for (const h of ['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'accept-encoding']) {
			headers.delete(h);
		}

		const init = { method: request.method, headers, redirect: 'follow' };
		if (!['GET', 'HEAD'].includes(request.method)) {
			init.body = await request.arrayBuffer();
		}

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

		// YouTube's bot gate can answer per egress IP and stays up for a while,
		// so a gated JSON answer is retried after a pause; the edge then reuses
		// a different upstream connection and a clean IP usually answers.
		const pauses = [0, 600];
		for (let attempt = 0; attempt < pauses.length; attempt++) {
			if (pauses[attempt]) await new Promise((resolve) => setTimeout(resolve, pauses[attempt]));
			const upstream = await fetch(parsed.toString(), init);
			const body = await upstream.arrayBuffer();
			const resp = new Response(body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers: upstream.headers
			});
			if (attempt === pauses.length - 1 || !isBotGated(body)) {
				// Keep good answers for the next hour so repeat plays skip the
				// gate; gated answers are not worth caching.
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
		}
	}
};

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
