import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';

export function publicIPv4(address) {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
export function connectTarget(authority, domains) {
  if (typeof authority !== 'string' || !/^[a-z0-9.-]+:443$/.test(authority)) throw Error('Denied target');
  const host = authority.slice(0, -4);
  if (net.isIP(host) || host.endsWith('.') || !domains.includes(host)) throw Error('Denied target');
  return host;
}
export function createProxy(domains, lookup = dns.lookup) {
  const server = http.createServer((_request, response) => { response.writeHead(403); response.end(); });
  server.maxConnections = 32; server.headersTimeout = 5000; server.requestTimeout = 10_000; server.maxHeadersCount = 24;
  server.on('connect', async (request, socket, head) => {
    socket.on('error', () => {}); socket.setTimeout(120_000, () => socket.destroy());
    try {
      const host = connectTarget(request.url, domains);
      if (head.length || request.rawHeaders.join('').length > 8192) throw Error('Invalid tunnel');
      const records = await Promise.race([lookup(host, { family: 4, all: true, verbatim: true }), new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('DNS timeout')), 10_000); timer.unref(); })]);
      if (!records.length || records.some(record => !publicIPv4(record.address))) throw Error('Denied address');
      // Pin the checked address; never do a second resolver lookup in connect().
      const upstream = net.connect({ host: records[0].address, port: 443 });
      const deadline = setTimeout(() => upstream.destroy(), 5000);
      upstream.on('connect', () => { clearTimeout(deadline); socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); socket.pipe(upstream); upstream.pipe(socket); });
      upstream.on('error', () => socket.destroy()); upstream.setTimeout(120_000, () => upstream.destroy());
      upstream.on('close', () => { clearTimeout(deadline); socket.destroy(); }); socket.on('close', () => upstream.destroy());
    } catch (error) {
      const reason = ['Denied target', 'Invalid tunnel', 'Denied address', 'DNS timeout'].includes(error?.message) ? error.message.replaceAll(' ', '-') : 'resolution-failed';
      socket.end(`HTTP/1.1 403 Forbidden\r\nX-Kitchen-Denial: ${reason}\r\nConnection: close\r\n\r\n`);
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const domains = (process.env.KITCHEN_DOMAINS ?? '').split(',').filter(Boolean);
  if (!domains.length || domains.some(domain => !/^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]+$/.test(domain))) process.exit(1);
  const seconds = Number(process.env.KITCHEN_LIFETIME_SECONDS);
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 3900) process.exit(1);
  const server = createProxy(domains); server.listen(3128, '0.0.0.0');
  setTimeout(() => { server.closeAllConnections(); process.exit(0); }, seconds * 1000);
}
