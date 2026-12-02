import { withinBudget } from './budget';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import type { Evidence } from './schema';
import { extractSiteBusiness, type SiteBusiness } from './site-details';

const userAgent = 'try-comercial-bot';
const maxBytes = 200 * 1024;
export function isPublicAddress(address: string) {
  if (isIP(address) === 6) return /^2[0-9a-f]{3}:/i.test(address) && !/^2001:(?:db8|0):/i.test(address);
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0) || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19));
}

/** Pin the validated DNS answer to the socket to prevent DNS rebinding. */
async function requestPage(url: URL, origin: string, signal?: AbortSignal): Promise<{ status: number; text: string; location?: string }> {
  signal?.throwIfAborted();
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password || !['', '80', '443'].includes(url.port)) throw new Error('URL no permitida');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const addresses = await Promise.race([
      lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true }),
      new Promise<never>((_, reject) => (signal ? AbortSignal.any([signal, controller.signal]) : controller.signal).addEventListener('abort', () => reject(new Error('Timeout DNS')), { once: true })),
    ]);
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new Error('Destino privado o reservado');
    const pinned = addresses[0];
    const response = await new Promise<{ status: number; text: string; location?: string }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).get(url, {
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        family: pinned.family,
        headers: { 'user-agent': userAgent, accept: 'text/html,text/plain', 'accept-encoding': 'identity' },
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
      }, res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) { res.destroy(); resolve({ status, text: '', location: res.headers.location }); return; }
        if (Number(res.headers['content-length'] ?? 0) > maxBytes) { res.destroy(); reject(new Error('Página demasiado grande')); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) res.destroy(new Error('Página demasiado grande'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
      });
      request.on('error', reject);
    });
    return response;
  } finally { clearTimeout(timer); }
}

export function robotsAllowed(text: string, path: string) {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let group = { agents: [] as string[], rules: [] as { allow: boolean; path: string }[] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0];
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === 'user-agent') {
      if (group.rules.length) { groups.push(group); group = { agents: [], rules: [] }; }
      group.agents.push(value.toLowerCase());
    } else if (['allow', 'disallow'].includes(key) && value) group.rules.push({ allow: key === 'allow', path: value });
  }
  groups.push(group);
  const specific = groups.filter(item => item.agents.some(agent => agent !== '*' && userAgent.includes(agent)));
  const applicable = specific.length ? specific : groups.filter(item => item.agents.includes('*'));
  const matches = applicable.flatMap(item => item.rules).filter(rule => {
    const pattern = rule.path.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${pattern}`).test(path);
  }).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return matches[0]?.allow ?? true;
}

export function htmlText(html: string) {
  return html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'").replace(/\s+/g, ' ').trim();
}

/** Only canonical aliases of this exact hostname, never arbitrary subdomains. */
export function isCanonicalRedirect(from: URL, to: URL) {
  const base = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, '');
  return ['http:', 'https:'].includes(to.protocol) && !to.username && !to.password &&
    !to.port && base(from) === base(to) && !(from.protocol === 'https:' && to.protocol === 'http:');
}

/** Mudanza de dominio aceptada: destino https, portada, sin credenciales ni puertos, y otro nombre de host. */
export function isDomainMove(from: URL, to: URL) {
  const base = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, '');
  return from.pathname === '/' && to.protocol === 'https:' && !to.username && !to.password && !to.port &&
    (to.pathname === '/' || to.pathname === '') && !to.search && base(from) !== base(to) && to.hostname.includes('.');
}

class RobotsDenied extends Error {}
class RobotsMoved extends Error {}

export async function crawlCompanyWebsite(website: string | null, request = requestPage, options: { signal?: AbortSignal; budgetMs?: number } = {}): Promise<{ sources: Evidence[]; note: string; business?: SiteBusiness[] }> {
  if (!website) return { sources: [], note: 'Sin web: ficha basada únicamente en los datos registrados en el CRM.' };
  // Explicit offline E2E mode: all website requests are replaced, including research fixtures.
  if (process.env.E2E_WEBSITE_MOCK === '1' && request === requestPage) {
    const fixture = new URL(website).searchParams.get('fixture');
    if (fixture && /^empresa-[a-f0-9]+\.example\.invalid$/.test(new URL(website).hostname)) {
      request = async url => ({ status: url.pathname === '/robots.txt' ? 404 : 200, text: `<title>${fixture.replace(/[<>&]/g, '')}</title><p>Servicios corporativos y atención a empresas. Contacto y actividad comercial.</p>` });
    } else if (new URL(website).hostname.endsWith('.fase19.example.invalid')) {
      const other = new URL(website).hostname.startsWith('otra.');
      request = async url => ({ status: url.pathname === '/robots.txt' ? 404 : 200, text: `<title>${other ? 'Ferretería Remota Incompatible' : '[SIMULADA] Fase19 coincide'}</title><p>Actividad comercial y servicios a empresas. Información corporativa de nuestra organización.</p>` });
    } else if (website !== 'https://completar.example.invalid') return { sources: [], note: 'Web omitida en la prueba sin red.' };
    else request = async url => ({ status: url.pathname === '/robots.txt' ? 404 : 200, text: '<title>[SIMULADA] Web propia</title><a href="mailto:info@completar.example.invalid">Email corporativo</a>' });
  }
  const deadline = Date.now() + Math.min(options.budgetMs ?? 30_000, 30_000);
  const boundedRequest: typeof requestPage = (url, origin) => withinBudget(signal => request(url, origin, options.signal ? AbortSignal.any([signal, options.signal]) : signal), deadline - Date.now());
  try {
    let home = new URL(website.includes('://') ? website : `https://${website}`);
    home.pathname = '/'; home.search = ''; home.hash = '';
    const robotsCache = new Map<string, string>();
    async function loadRobots(origin: string) {
      const cached = robotsCache.get(origin);
      if (cached !== undefined) return cached;
      let url = new URL('/robots.txt', origin);
      for (let redirects = 0; redirects <= 4; redirects++) {
        // requestPage validates and pins public DNS again for every new origin.
        const response = await boundedRequest(url, url.origin);
        if (response.location && response.status >= 300 && response.status < 400) {
          const next = new URL(response.location, url);
          if (!isCanonicalRedirect(url, next) || next.pathname !== '/robots.txt') throw new RobotsMoved('Redirección de robots no permitida');
          url = next; continue;
        }
        if (response.status !== 200 && response.status !== 404) throw new Error('robots.txt no disponible');
        const rules = response.status === 404 ? '' : response.text;
        robotsCache.set(origin, rules); robotsCache.set(url.origin, rules);
        return rules;
      }
      throw new Error('Demasiadas redirecciones de robots');
    }
    async function resolveMovedHome(initial: URL) {
      let url = initial;
      for (let hops = 0; hops < 4; hops++) {
        try { await loadRobots(url.origin); return url; } catch (error) {
          // Solo una redirección de robots.txt fuera del dominio indica mudanza; tiempo agotado u otros errores se propagan.
          if (!(error instanceof RobotsMoved)) throw error;
        }
        // robots.txt no se puede leer en este origen: solo se comprueba si la portada redirige a otro dominio.
        const response = await boundedRequest(url, url.origin);
        if (!response.location || response.status < 300 || response.status >= 400) return url;
        const next = new URL(response.location, url);
        if (isCanonicalRedirect(url, next)) { url = next; continue; }
        if (isDomainMove(url, next)) return new URL('/', next.origin);
        return url;
      }
      return url;
    }
    async function fetchAllowedPage(initial: URL) {
      let url = initial;
      for (let redirects = 0; redirects <= 4; redirects++) {
        const robots = await loadRobots(url.origin);
        if (!robotsAllowed(robots, url.pathname + url.search)) throw new RobotsDenied();
        const response = await boundedRequest(url, url.origin);
        if (response.location && response.status >= 300 && response.status < 400) {
          const next = new URL(response.location, url);
          if (!isCanonicalRedirect(url, next)) throw new Error('Redirección fuera de la web de empresa');
          url = next; continue;
        }
        return { ...response, url };
      }
      throw new Error('Demasiadas redirecciones');
    }
    // Webs que se han mudado de dominio (p. ej. http://www.construccioneslecha.com → https://lecha.es):
    // se sigue UNA mudanza, solo desde la portada, hacia la portada https del nuevo dominio; allí se vuelve a respetar robots.txt.
    home = await resolveMovedHome(home);
    const result = await fetchAllowedPage(home);
    if (result.status !== 200) throw new Error('Home no disponible');
    home = result.url;
    const sources: Evidence[] = [{ id: 'web-1', url: home.href, date: new Date().toISOString(), text: htmlText(result.text).slice(0, 30_000) || 'Web sin texto extraíble' }];
    const business = [extractSiteBusiness(result.text, home.href, sources[0].date)];
    const links = [...result.text.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(match => {
      try { return new URL(match[1], home); } catch { return null; }
    }).filter((url): url is URL => Boolean(url && url.origin === home.origin && /contact|quienes|qui[eé]nes|about|nosotros|empresa/i.test(url.pathname)));
    const visited = new Set([home.href]);
    for (const url of links) {
      url.hash = ''; url.search = '';
      if (visited.size === 3 || Date.now() >= deadline || options.signal?.aborted) break;
      if (visited.has(url.href)) continue;
      visited.add(url.href);
      try {
        const page = await fetchAllowedPage(url);
        if (page.status === 200) {
          const date = new Date().toISOString();
          sources.push({ id: `web-${sources.length + 1}`, url: page.url.href, date, text: htmlText(page.text).slice(0, 30_000) || 'Sin texto extraíble' });
          business.push(extractSiteBusiness(page.text, page.url.href, date));
        }
      } catch { /* A failed optional page is not evidence. */ }
    }
    return { sources, business, note: `${sources.length} páginas públicas consultadas respetando robots.txt.` };
  } catch (error) { return { sources: [], note: error instanceof RobotsDenied ? 'robots.txt impide investigar esta web; se usan datos del CRM.' : 'Web no consultable de forma segura; ficha basada en el CRM, pendiente de verificar.' }; }
}
