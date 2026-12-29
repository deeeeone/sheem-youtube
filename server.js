/**
 * Plain Node server for the Sheem YouTube addon, for running on a VPS
 * instead of a Cloudflare Worker. It hands every request to the addon's
 * fetch() from worker.js and copies the Response back out.
 *
 * Runs a small cluster so multiple requests are handled in parallel
 * under load; one worker can die without taking the site down.
 */
import cluster from 'node:cluster';
import http from 'node:http';
import os from 'node:os';

if (cluster.isPrimary) {
	const workers = Math.max(2, Math.min(os.cpus().length, 4));
	for (let i = 0; i < workers; i++) cluster.fork();
	cluster.on('exit', (worker) => {
		console.error(`worker ${worker.process.pid} died, restarting`);
		cluster.fork();
	});
} else {
	// Node has no Cache API; the addon uses globalThis.caches when present.
	// A tiny in-memory store keeps repeated Deezer lookups off the network.
	const store = new Map();
	globalThis.caches = {
		default: {
			async match(req) {
				const hit = store.get(req.url);
				if (!hit) return undefined;
				if (hit.expires < Date.now()) {
					store.delete(req.url);
					return undefined;
				}
				return new Response(hit.body, { headers: { 'content-type': 'application/json' } });
			},
			async put(req, res) {
				const body = await res.text();
				const m = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '');
				const ttl = (m ? Number(m[1]) : 600) * 1000;
				if (store.size > 500) store.delete(store.keys().next().value);
				store.set(req.url, { expires: Date.now() + ttl, body });
			}
		}
	};

	// YouTube bot-detects datacenter IPs on its player API ("Sign in to confirm
	// you're not a bot"). Route YouTube API calls through a clean-IP relay Worker
	// so stream links come back. Set YT_RELAY to the relay's URL.
	if (process.env.YT_RELAY) globalThis.SHEEM_YT_RELAY = process.env.YT_RELAY;

	const { default: worker } = await import('./worker.js');
	const server = http.createServer(async (req, res) => {
		try {
			const host = req.headers.host ?? 'localhost';
			const request = new Request(`http://${host}${req.url}`, { method: req.method, headers: req.headers });
			const response = await worker.fetch(request);
			const headers = Object.fromEntries(response.headers);
			res.writeHead(response.status, headers);
			res.end(Buffer.from(await response.arrayBuffer()));
		} catch (err) {
			console.error(err);
			if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'Something went wrong in this addon' }));
		}
	});

	const port = Number(process.env.PORT) || 8095;
	server.listen(port, '127.0.0.1', () => console.log(`sheem-youtube worker ${process.pid} on ${port}`));
}
