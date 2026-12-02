import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { verifyCandidate, discoveryRejection, verifyExistingCompany, verifyPendingCompanies, coherentName } from './verification';
import { osmClosed } from '../sources/openstreetmap';
import { GooglePlacesAdapter, placesFieldMask } from '../sources/google-places';
import type { CandidateCompany } from '../sources/types';
import type { crawlCompanyWebsite } from '../research/crawler';
const candidate: CandidateCompany = { name: 'Almazara Matarranya S.L.', city: 'Calanda', province: 'Teruel', country: 'ES', website: 'https://almazara.invalid', corporatePhone: '978123456', address: null, category: 'aceite', source: 'google-places', sourceRef: 'place-private', sourceUrl: null, simulated: false };
const site = (text: string, business?: { name?: string; city?: string; phone?: string }[]): typeof crawlCompanyWebsite => async () => ({ sources: [{ id: 'web-1', url: 'https://independent.invalid', text, date: new Date().toISOString() }], note: '', business: business?.map(item => ({ ...item, url: 'https://independent.invalid', date: new Date().toISOString() })) });
const filler = ' Servicios empresariales y fabricación de productos para nuestros clientes.';
describe('doble filtro gratuito', () => {
  it.each(['CLOSED_PERMANENTLY', 'CLOSED_TEMPORARILY'])('descarta Google %s sin consultar web', async businessStatus => {
    const crawl = vi.fn(); expect(await verifyCandidate({ ...candidate, businessStatus }, { crawl })).toMatchObject({ verificationStatus: 'REJECTED', verificationReasons: ['CERRADA'] }); expect(crawl).not.toHaveBeenCalled();
  });
  it('pide businessStatus en la búsqueda y lo trata como transitorio', async () => {
    expect(placesFieldMask.split(',')).toContain('places.businessStatus');
    const adapter = new GooglePlacesAdapter('fake', { fetcher: vi.fn(async () => new Response(JSON.stringify({ places: [{ id: 'closed-id', displayName: { text: 'Dato Google' }, businessStatus: 'CLOSED_PERMANENTLY', addressComponents: [{ shortText: 'ES', types: ['country'] }], internationalPhoneNumber: '978123456' }] }))) });
    const found = await adapter.search({ country: 'ES', provinces: ['Teruel'], municipalities: ['Calanda'], keywords: ['almazara'], comarcas: [], cnaeCodes: [], productLine: 'Athenea', maxResults: 5 });
    expect(discoveryRejection(found[0])?.verificationReasons).toEqual(['CERRADA']);
  });
  it.each<Record<string, string>>([{ 'disused:shop': 'wine' }, { 'abandoned:office': 'company' }, { 'was:shop': 'wine' }, { end_date: '2020-01-01' }, { shop: 'vacant' }])('detecta cierre OSM %j', tags => { expect(osmClosed(tags)).toBe(true); });
  it('fecha futura y etiqueta normal no cierran; desconocido no equivale a cerrada', () => {
    expect(osmClosed({ end_date: '2099-12-31', shop: 'wine' })).toBe(false); expect(discoveryRejection(candidate)).toBeNull();
    expect(discoveryRejection({ ...candidate, website: null, corporatePhone: null })?.verificationReasons).toEqual(['SIN_CANALES']);
    expect(discoveryRejection({ ...candidate, name: 'Almazara extinguida' })?.verificationReasons).toEqual(['ENTIDAD_DESCARTABLE']);
  });
  it.each([
    ['Almazara Matarranya Sociedad Limitada' + filler, 'WEB_NOMBRE'],
    ['Teléfono corporativo 978 123 456' + filler, 'WEB_TELEFONO'],
    ['Nuestros servicios en Calanda' + filler, 'WEB_MUNICIPIO'],
  ])('confirma gratuitamente por %s', async (text, reason) => {
    expect(await verifyCandidate(candidate, { crawl: site(text) })).toMatchObject({ verificationStatus: 'VERIFIED', verificationReasons: expect.arrayContaining([reason]) });
  });
  it('ignora formas jurídicas al comparar nombres', () => { expect(coherentName('Matarranya S.C.L.', 'Matarranya Sociedad Cooperativa')).toBe(true); });
  it.each(['Domain for sale. Buy this domain', 'Dominio en venta' + filler, 'En construcción', ''])('rechaza web aparcada o vacía: %s', async text => { expect((await verifyCandidate(candidate, { crawl: site(text) })).verificationReasons).toEqual(['WEB_APARCADA']); });
  it('rechaza otra empresa aunque mencione el municipio', async () => {
    expect((await verifyCandidate(candidate, { crawl: site('Ferretería Remota en Calanda' + filler, [{ name: 'Ferretería Remota' }]) })).verificationStatus).toBe('REJECTED');
  });
  it('rechaza municipio contradictorio', async () => { expect((await verifyCandidate(candidate, { crawl: site(candidate.name + filler, [{ name: candidate.name, city: 'Madrid' }]) })).verificationReasons).toEqual(['DATOS_CONTRADICTORIOS']); });
  it('no eleva una web sin coincidencias ni una web inaccesible', async () => {
    expect((await verifyCandidate(candidate, { crawl: site(filler) })).verificationStatus).toBe('DOUBTFUL');
    expect((await verifyCandidate(candidate, { crawl: async () => ({ sources: [], note: 'robots' }) })).verificationReasons).toEqual(['WEB_NO_DISPONIBLE']);
  });
  it('sin web es dudosa y dos fuentes independientes coherentes la verifican', async () => {
    const own = { ...candidate, website: null };
    expect((await verifyCandidate(own)).verificationStatus).toBe('DOUBTFUL');
    expect((await verifyCandidate(own, { peers: [{ ...own, source: 'openstreetmap' }] })).verificationReasons).toEqual(['DOS_FUENTES']);
    expect((await verifyCandidate(own, { peers: [{ ...own, source: 'openstreetmap', city: 'Madrid' }, own] })).verificationStatus).toBe('DOUBTFUL');
  });
  it('acota dependencias lentas y no presenta el tiempo agotado como confirmado', async () => {
    expect((await verifyCandidate(candidate, { budgetMs: 1, crawl: () => new Promise(() => {}) })).verificationReasons).toEqual(['LIMITE_TIEMPO']);
  });
  it('verificar datos actualiza solo el veredicto; no persiste metadatos de Google', async () => {
    const update = vi.fn(); const db = { company: { findUniqueOrThrow: async () => ({ id: 'safe-company', name: 'Empresa detectada · perfil · place-private', sourceIdentities: [{ source: 'google-places', sourceRef: candidate.sourceRef }], country: 'ES', website: null }), update } } as unknown as PrismaClient;
    await verifyExistingCompany(db, 'safe-company', { details: async () => candidate, crawl: site(candidate.name + filler) });
    expect(update).toHaveBeenCalledWith({ where: { id: 'safe-company' }, data: { verificationStatus: 'VERIFIED', verificationReasons: ['WEB_NOMBRE'], verifiedAt: expect.any(Date) } });
    expect(JSON.stringify(update.mock.calls)).not.toContain(candidate.name);
    expect(JSON.stringify(update.mock.calls)).not.toContain(candidate.corporatePhone!);
  });
  it('la verificación de una aceptada contrasta sus datos propios y no reemplaza el nombre con Google', async () => {
    const update = vi.fn();
    const db = { company: { findUniqueOrThrow: async () => ({ id: 'existing', name: 'Almazara Matarranya', city: 'Calanda', country: 'ES', website: candidate.website, phone: candidate.corporatePhone, sourceIdentities: [{ source: 'google-places', sourceRef: candidate.sourceRef }] }), update } } as unknown as PrismaClient;
    await verifyExistingCompany(db, 'existing', { details: async () => ({ ...candidate, name: 'Nombre ajeno de Google' }), crawl: site(candidate.name + filler) });
    expect(update.mock.calls[0][0].data.verificationStatus).toBe('VERIFIED');
    expect(Object.keys(update.mock.calls[0][0].data).sort()).toEqual(['verificationReasons', 'verificationStatus', 'verifiedAt']);
  });
  it('verificar pendientes selecciona solo UNCHECKED pendientes con tope de 20', async () => {
    const findMany = vi.fn(async () => Array.from({ length: 20 }, (_, index) => ({ id: `pending-${index}` })));
    const update = vi.fn();
    const db = { company: { findMany, findUniqueOrThrow: async () => ({ name: candidate.name, city: 'Calanda', country: 'ES', website: null, phone: '978123456', sourceIdentities: [] }), update } } as unknown as PrismaClient;
    expect(await verifyPendingCompanies(db)).toEqual({ version: 20 });
    expect(findMany).toHaveBeenCalledWith({ where: { acceptanceStatus: 'PENDING', verificationStatus: 'UNCHECKED' }, orderBy: { createdAt: 'asc' }, take: 20 });
    expect(update).toHaveBeenCalledTimes(20);
    expect(update.mock.calls[0][0].data.verificationStatus).toBe('DOUBTFUL');
  });

});
