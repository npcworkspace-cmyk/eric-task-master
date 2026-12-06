import http from 'node:http';
import net from 'node:net';
import { RequestError, Server } from 'proxy-chain';

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

/** Entirely local authenticated proxy and synthetic IP/geo check services. */
export async function createProxyFixture({ protocol = 'http', ip = '198.51.100.21', remoteHosts = {} } = {}) {
  const username = 'fixture-user';
  const password = 'fixture-password';
  const sockets = new Set();
  let authentications = 0;
  let upstreamRequests = 0;
  const destinations = [];
  const check = http.createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url.startsWith('/geo/') ? {
      success: true, ip, country: 'Fixture Country', region: 'Fixture Region', city: 'Fixture City',
      country_code: 'US', timezone: { id: 'America/New_York' }, latitude: 40.7, longitude: -74.0
    } : { ip }));
  });
  await listen(check);
  const checkUrl = `http://127.0.0.1:${check.address().port}`;
  let upstream;
  if (protocol === 'http') {
    upstream = new Server({ host: '127.0.0.1', port: 0, verbose: false,
      prepareRequestFunction: (value) => {
        upstreamRequests++;
        const accepted = value.username === username && value.password === password;
        if (accepted) authentications++;
        if (accepted && !['127.0.0.1', 'localhost', '::1'].includes(value.hostname)) {
          throw new RequestError('Local fixture destination only', 502);
        }
        return { requestAuthentication: !accepted };
      } });
    upstream.on('requestFailed', () => {});
    await upstream.listen();
  } else {
    upstream = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      client.on('error', () => {});
      let buffer = Buffer.alloc(0);
      let stage = 'greeting';
      const data = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (stage === 'greeting') {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
          if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]).includes(2)) return client.destroy();
          buffer = buffer.subarray(2 + buffer[1]);
          client.write(Buffer.from([5, 2]));
          stage = 'auth';
        }
        if (stage === 'auth') {
          if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
          const userLength = buffer[1];
          const passLength = buffer[2 + userLength];
          if (buffer.length < 3 + userLength + passLength) return;
          const accepted = buffer.subarray(2, 2 + userLength).toString() === username &&
            buffer.subarray(3 + userLength, 3 + userLength + passLength).toString() === password;
          if (!accepted) { client.end(Buffer.from([1, 1])); return; }
          authentications++;
          buffer = buffer.subarray(3 + userLength + passLength);
          client.write(Buffer.from([1, 0]));
          stage = 'connect';
        }
        if (stage === 'connect') {
          if (buffer.length < 5) return;
          const type = buffer[3];
          const size = type === 1 ? 4 : type === 3 ? buffer[4] : 16;
          const start = type === 3 ? 5 : 4;
          if (buffer.length < start + size + 2) return;
          const host = type === 1 ? [...buffer.subarray(start, start + 4)].join('.')
            : type === 3 ? buffer.subarray(start, start + size).toString() : '::1';
          const port = buffer.readUInt16BE(start + size);
          destinations.push({ host, type });
          const remaining = buffer.subarray(start + size + 2);
          client.removeListener('data', data);
          upstreamRequests++;
          const remoteHost = Object.hasOwn(remoteHosts, host) ? remoteHosts[host] : host;
          if (!['127.0.0.1', 'localhost', '::1'].includes(remoteHost)) {
            client.end(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 0]));
            return;
          }
          const target = net.createConnection({ host: remoteHost, port }, () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (remaining.length) target.write(remaining);
            client.pipe(target); target.pipe(client);
          });
          sockets.add(target);
          target.on('close', () => sockets.delete(target));
          target.on('error', () => client.destroy());
          client.on('close', () => target.destroy());
          stage = 'forward';
        }
      };
      client.on('data', data);
    });
    await listen(upstream);
  }
  const port = protocol === 'http' ? upstream.port : upstream.address().port;
  return {
    record: { revision: 1, config: { source: 'static', protocol, server: `${protocol}://127.0.0.1:${port}`, username, password,
      policy: 'sticky', ttlMinutes: 1440 }, cache: null, lastCheck: null },
    ip, ipCheckUrl: `${checkUrl}/ip`, geoUrl: `${checkUrl}/geo/`,
    get authentications() { return authentications; },
    get upstreamRequests() { return upstreamRequests; },
    get destinations() { return destinations.map((item) => ({ ...item })); },
    async close() {
      for (const socket of sockets) socket.destroy();
      if (protocol === 'http') await upstream.close(true);
      else await new Promise((resolve) => upstream.close(resolve));
      check.closeAllConnections();
      await new Promise((resolve) => check.close(resolve));
    }
  };
}
