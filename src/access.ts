import { isIPv4 } from 'node:net';
import { httpUrl } from './gitlab';

const local = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function allowDestination(url: URL, exception?: string) {
  return url.protocol === 'https:' || local.has(url.hostname) ||
    (url.protocol === 'http:' && !!exception && url.href === httpUrl(exception).href);
}

// Only the configured Host is accepted, even on an all-interface listener.
export function privateIPv4(host: string) {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function accessPolicy(host: string, port: number, origin?: string) {
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Invalid MIRROR_HOST.');
  const publicUrl = httpUrl(origin || 'http://127.0.0.1:' + port);
  if (publicUrl.pathname !== '/' || (publicUrl.protocol === 'http:' &&
      !local.has(publicUrl.hostname) && !privateIPv4(publicUrl.hostname))) {
    throw new Error('Set ECHO_ORIGIN to an HTTPS, private IPv4 or loopback origin, without a path.');
  }
  const origins = new Set([publicUrl.origin]);
  if (local.has(publicUrl.hostname)) {
    const alias = new URL(publicUrl);
    alias.hostname = alias.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
    origins.add(alias.origin);
  }
  return (request: Request) => {
    const hostHeader = request.headers.get('host')?.toLowerCase();
    const allowed = [...origins].find(value => new URL(value).host === hostHeader);
    if (!allowed || (request.method !== 'GET' && request.headers.get('origin') !== allowed)) return 403;
    return 200;
  };
}
