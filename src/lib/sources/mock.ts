import { createHash } from 'node:crypto';
import { type SourceAdapter, type SearchCriteria, type CandidateCompany, searchQueries } from './types';

export class MockSourceAdapter implements SourceAdapter {
  readonly id = 'mock' as const;
  async search(criteria: SearchCriteria): Promise<CandidateCompany[]> {
    if (process.env.GOOGLE_PLACES_API_KEY?.trim()) throw new Error('MOCK_DISABLED_WITH_GOOGLE_KEY');
    const query = searchQueries(criteria).next().value;
    if (!query) return [];
    criteria.onQuery?.(query.text);
    if (process.env.E2E_WEBSITE_MOCK === '1' && criteria.keywords.includes('fase19')) {
      await new Promise(resolve => setTimeout(resolve, 1800));
      return ['coincide', 'cerrada', 'sin-web', 'otra'].map((kind, index) => ({
        name: `[SIMULADA] Fase19 ${kind}`, city: query.city, province: query.province, country: criteria.country,
        address: null, website: kind === 'sin-web' ? null : `https://${kind}.fase19.example.invalid`, corporatePhone: `97845000${index}`,
        category: 'taller', source: this.id, sourceRef: `fase19-${kind}`, sourceUrl: null, simulated: true,
        businessStatus: kind === 'cerrada' ? 'CLOSED_PERMANENTLY' : 'OPERATIONAL',
      }));
    }
    return Array.from({ length: Math.max(1, Math.floor(criteria.maxResults / 5)) }, (_, index) => {
      const ref = createHash('sha256').update(`${criteria.country}:${query.text}:${index}`).digest('hex').slice(0, 24);
      return { name: `[SIMULADA] ${query.keyword} ${query.city} ${index + 1}`, city: query.city, province: query.province, country: criteria.country,
        address: null, website: `https://empresa-${ref}.example.invalid/?fixture=${encodeURIComponent(`[SIMULADA] ${query.keyword} ${query.city} ${index + 1}`)}`, corporatePhone: null,
        category: query.keyword, source: this.id, sourceRef: ref, sourceUrl: `https://example.invalid/mock/${ref}`, simulated: true };
    });
  }
}
