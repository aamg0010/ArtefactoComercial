import type { PrismaClient } from '@prisma/client';
import type { CandidateCompany } from '../sources/types';
import { crawlCompanyWebsite } from '../research/crawler';
import { withinBudget } from '../research/budget';
import { normalizeText } from '../normalization';
import { normalizedPhone } from './deduplication';
import { CITY_PENDING, einformaDescartable } from '../sources/einforma';
import { GooglePlacesAdapter } from '../sources/google-places';
import { z } from 'zod';

export const verificationLimits = { candidateMultiplier: 5, companyMs: 9_000, runMs: 180_000, pendingBatch: 20 };
export const reasonLabels: Record<string, string> = {
  CERRADA: 'La fuente indica cierre temporal o permanente', CIERRE_OSM: 'OpenStreetMap indica cierre o abandono',
  SIN_CANALES: 'Sin web ni teléfono corporativo', ENTIDAD_DESCARTABLE: 'Entidad inactiva o excluida',
  WEB_NO_PROPIA: 'El enlace corresponde a un directorio o red social, sin web propia comprobable',
  WEB_NOMBRE: 'La web propia confirma el nombre', WEB_TELEFONO: 'La web propia confirma el teléfono',
  WEB_MUNICIPIO: 'La web propia confirma el municipio', DOS_FUENTES: 'Dos fuentes independientes coherentes con teléfono',
  SIN_WEB: 'Con teléfono, sin web propia comprobable', WEB_SIN_COINCIDENCIA: 'La web responde sin coincidencias claras',
  WEB_NO_DISPONIBLE: 'Web caída o no consultable de forma segura', WEB_APARCADA: 'Dominio aparcado, en venta o web vacía',
  DATOS_CONTRADICTORIOS: 'La web identifica otra empresa o municipio', LIMITE_TIEMPO: 'Presupuesto de verificación agotado',
  RESCATE_MANUAL: 'Añadida igualmente por revisión manual', GOOGLE_NO_DISPONIBLE: 'No se pudieron consultar datos en vivo de Google',
};
export function verificationText(reasons: unknown) {
  return Array.isArray(reasons) ? reasons.filter((code): code is string => typeof code === 'string').map(code => reasonLabels[code] ?? code).join(' · ') : '';
}
export type Verdict = { verificationStatus: 'VERIFIED' | 'DOUBTFUL' | 'REJECTED'; verificationReasons: string[]; verifiedAt: Date };
const verdict = (verificationStatus: Verdict['verificationStatus'], ...verificationReasons: string[]): Verdict => ({ verificationStatus, verificationReasons, verifiedAt: new Date() });
export function discoveryRejection(candidate: CandidateCompany): Verdict | null {
  if (/^CLOSED_(PERMANENTLY|TEMPORARILY)$/.test(candidate.businessStatus ?? '')) return verdict('REJECTED', 'CERRADA');
  if (candidate.closureReasons?.length) return verdict('REJECTED', 'CIERRE_OSM');
  if (einformaDescartable(candidate.name)) return verdict('REJECTED', 'ENTIDAD_DESCARTABLE');
  if (!candidate.website && !normalizedPhone(candidate.corporatePhone, candidate.country)) return verdict('REJECTED', 'SIN_CANALES');
  return null;
}
const tokens = (name: string) => normalizeText(name).replace(/\b(s\.?l\.?u?|s\.?a\.?s?|s\.?c\.?l?|sociedad|limitada|anonima|cooperativa|de|del|la|el|y)\b/g, ' ').split(/[^a-z0-9]+/).filter(token => token.length >= 3);
export function coherentName(a: string, b: string) {
  const left = tokens(a); const right = tokens(b);
  return left.length > 0 && right.length > 0 && left.filter(token => right.includes(token)).length / Math.min(left.length, right.length) >= 0.6;
}
const knownCity = (city: string) => Boolean(city && normalizeText(city) !== normalizeText(CITY_PENDING) && !/pendiente/i.test(city));
export function coherentSources(a: CandidateCompany, b: CandidateCompany) {
  return a.source !== b.source && ['google-places', 'openstreetmap', 'rues', 'einforma'].includes(a.source)
    && ['google-places', 'openstreetmap', 'rues', 'einforma'].includes(b.source) && a.country === b.country
    && !discoveryRejection({ ...b, website: b.website || 'https://channel.invalid' })
    && coherentName(a.name, b.name) && knownCity(a.city) && knownCity(b.city) && normalizeText(a.city) === normalizeText(b.city);
}
export async function verifyCandidate(candidate: CandidateCompany, options: { peers?: CandidateCompany[]; crawl?: typeof crawlCompanyWebsite; budgetMs?: number; signal?: AbortSignal } = {}): Promise<Verdict> {
  const rejected = discoveryRejection(candidate); if (rejected) return rejected;
  if (!candidate.website) {
    if (normalizedPhone(candidate.corporatePhone, candidate.country) && options.peers?.some(peer => coherentSources(candidate, peer))) return verdict('VERIFIED', 'DOS_FUENTES');
    return verdict('DOUBTFUL', 'SIN_WEB');
  }
  if (/(^|\.)(facebook\.com|instagram\.com|linkedin\.com|google\.com|google\.es|maps\.app\.goo\.gl|paginasamarillas\.es)$/.test(new URL(candidate.website).hostname)) return verdict('DOUBTFUL', 'WEB_NO_PROPIA');
  const budgetMs = Math.min(verificationLimits.companyMs, options.budgetMs ?? verificationLimits.companyMs);
  if (budgetMs <= 0 || options.signal?.aborted) return verdict('DOUBTFUL', 'LIMITE_TIEMPO');
  let site: Awaited<ReturnType<typeof crawlCompanyWebsite>>;
  try { site = await withinBudget(signal => (options.crawl ?? crawlCompanyWebsite)(candidate.website, undefined, { budgetMs, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal }), budgetMs); }
  catch { return verdict('DOUBTFUL', 'LIMITE_TIEMPO'); }
  if (!site.sources.length) return verdict('REJECTED', 'WEB_NO_DISPONIBLE');
  const text = normalizeText(site.sources.map(page => page.text).join(' '));
  if (text.length < 35 || /domain (for sale|parked)|dominio (en venta|aparcado)|buy this domain|sedo parking|parkingcrew/.test(text)
      || text.length < 500 && /en construccion|under construction|coming soon|proximamente/.test(text)) return verdict('REJECTED', 'WEB_APARCADA');
  const business = site.business ?? [];
  const name = coherentName(candidate.name, text);
  const phone = normalizedPhone(candidate.corporatePhone, candidate.country);
  const phoneMatch = Boolean(phone && (business.some(page => normalizedPhone(page.phone, candidate.country) === phone) || [...text.matchAll(/(?:\+|00)?\d[\d ()-]{7,20}\d/g)].some(match => normalizedPhone(match[0], candidate.country) === phone)));
  const city = knownCity(candidate.city) && new RegExp(`(^|[^a-z0-9])${normalizeText(candidate.city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(text);
  const otherName = business.some(page => page.name && tokens(page.name).length && !coherentName(candidate.name, page.name));
  const otherCity = business.some(page => page.city && knownCity(candidate.city) && normalizeText(page.city) !== normalizeText(candidate.city));
  if (otherCity || otherName && !name && !phoneMatch) return verdict('REJECTED', 'DATOS_CONTRADICTORIOS');
  if (name || phoneMatch || city) return verdict('VERIFIED', ...[name ? 'WEB_NOMBRE' : '', phoneMatch ? 'WEB_TELEFONO' : '', city ? 'WEB_MUNICIPIO' : ''].filter(Boolean));
  return verdict('DOUBTFUL', 'WEB_SIN_COINCIDENCIA');
}

export async function verifyExistingCompany(db: PrismaClient, companyId: string, dependencies: { crawl?: typeof crawlCompanyWebsite; details?: (id: string, country: 'ES' | 'CO') => Promise<CandidateCompany | null>; signal?: AbortSignal } = {}) {
  z.string().min(1).max(191).regex(/^[\w-]+$/).parse(companyId);
  const company = await db.company.findUniqueOrThrow({ where: { id: companyId }, include: { sourceIdentities: true } });
  const google = company.sourceIdentities.find(ref => ref.source === 'google-places');
  let candidate: CandidateCompany | null = null;
  if (google) try {
    candidate = await withinBudget(signal => (dependencies.details ?? (async (id, country) => process.env.GOOGLE_PLACES_API_KEY?.trim() && process.env.E2E_WEBSITE_MOCK !== '1' ? new GooglePlacesAdapter(process.env.GOOGLE_PLACES_API_KEY).details(id, country, signal) : null))(google.sourceRef, company.country), 8_000);
  } catch { /* Never persist transient Google data. */ }
  const own: CandidateCompany = { name: company.name, city: company.city ?? CITY_PENDING, province: company.region ?? '', country: company.country,
    website: company.website, corporatePhone: company.phone, category: company.sector ?? '', address: company.address, source: 'csv', sourceRef: company.id, sourceUrl: null, simulated: company.fictional };
  if (dependencies.signal?.aborted) return verdict('DOUBTFUL', 'LIMITE_TIEMPO');
  const registered = company.website || !company.name.startsWith('Empresa detectada ·');
  const selected = registered ? { ...own, businessStatus: candidate?.businessStatus } : candidate ?? own;
  const result = google && !candidate && !company.website ? verdict('DOUBTFUL', 'GOOGLE_NO_DISPONIBLE') : await verifyCandidate(selected, { crawl: dependencies.crawl, signal: dependencies.signal });
  if (dependencies.signal?.aborted) return verdict('DOUBTFUL', 'LIMITE_TIEMPO');
  await db.company.update({ where: { id: companyId }, data: result });
  return result;
}

export async function verifyPendingCompanies(db: PrismaClient, signal?: AbortSignal) {
  const rows = await db.company.findMany({ where: { acceptanceStatus: 'PENDING', verificationStatus: 'UNCHECKED' }, orderBy: { createdAt: 'asc' }, take: verificationLimits.pendingBatch });
  for (const row of rows) { if (signal?.aborted) break; await verifyExistingCompany(db, row.id, { signal }); }
  return { version: rows.length };
}
