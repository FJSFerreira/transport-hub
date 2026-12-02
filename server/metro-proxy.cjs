const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const METRO_API_BASE_URL = 'https://api.metrolisboa.pt:8243/estadoServicoML/1.0.1';
const STATIONS_URL = `${METRO_API_BASE_URL}/infoEstacao/todos`;
const DESTINATIONS_URL = `${METRO_API_BASE_URL}/infoDestinos/todos`;
const PORT = Number(process.env.METRO_PROXY_PORT || 3002);

function loadEnvFile() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;

  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

loadEnvFile();

const server = http.createServer(async (request, response) => {
  const requestUrl = new URL(request.url || '/', 'http://localhost');
  const stationsRequest = requestUrl.pathname === '/api/metro/stops';
  const destinationsRequest = requestUrl.pathname === '/api/metro/destinations';
  const arrivalsMatch = requestUrl.pathname.match(
    /^\/api\/metro\/stations\/([A-Za-z0-9_-]+)\/arrivals$/,
  );
  if (request.method !== 'GET' || (!stationsRequest && !destinationsRequest && !arrivalsMatch)) {
    response.writeHead(request.method === 'GET' ? 404 : 405, {
      'content-type': 'application/json',
      ...(request.method === 'GET' ? {} : { allow: 'GET' }),
    });
    response.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  const token = process.env.METRO_LISBOA_BEARER_TOKEN;
  if (!token) {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ error: 'Set METRO_LISBOA_BEARER_TOKEN in .env to enable Metro stops.' }),
    );
    return;
  }

  const upstreamUrl = stationsRequest
    ? STATIONS_URL
    : destinationsRequest
      ? DESTINATIONS_URL
      : `${METRO_API_BASE_URL}/tempoEspera/Estacao/${arrivalsMatch[1]}`;

  try {
    const upstream = await fetch(upstreamUrl, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'cache-control': 'no-store',
    });
    response.end(body);
  } catch (error) {
    console.error('Metro API request failed.', error);
    response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Metro service is unavailable.' }));
  }
});

server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log(`Metro API proxy listening on port ${PORT}.`);
});
