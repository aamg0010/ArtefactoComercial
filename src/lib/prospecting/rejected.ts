import type { SearchProfile, PrismaClient } from '@prisma/client';
import { sourceAdapter } from '../sources';
import { withinBudget } from '../research/budget';
import { candidateSchema, sourceNames, type CandidateCompany } from '../sources/types';
import { z } from 'zod';

export const rejectedMatchSchema = z.object({ source: z.enum(sourceNames), sourceRef: z.string(), outcome: z.string(), verificationStatus: z.string().optional(), verificationReasons: z.array(z.string()).optional(),
  // Solo fuentes abiertas (OSM, RUES, buscador eInforma, CSV): de Google nunca se guarda contenido, solo el place ID.
  candidate: candidateSchema.optional() });
/** Discarded records contain only references and verdicts. Open-source names are read afresh too. */
export async function readRejectedSources(profile: SearchProfile, refs: { source: string; sourceRef: string }[], options: { db?: PrismaClient; budgetMs?: number } = {}) {
  const found = new Map<string, CandidateCompany>();
  const deadline = Date.now() + (options.budgetMs ?? 3_000);
  for (const raw of [...new Set(refs.map(ref => ref.source))]) {
    if (raw === 'google-places' || Date.now() >= deadline) continue;
    const source = z.enum(sourceNames).safeParse(raw); if (!source.success) continue;
    try {
      const rows = await withinBudget(signal => sourceAdapter(source.data, options.db).search({ ...profile, signal, maxResults: Math.min(1000, profile.maxResults * 5), csvCandidates: profile.csvCandidates }), deadline - Date.now());
      for (const candidate of rows) if (refs.some(ref => ref.source === candidate.source && ref.sourceRef === candidate.sourceRef)) found.set(`${candidate.source}:${candidate.sourceRef}`, candidate);
    } catch { /* References remain rescuable on a later retry; never invent their business data. */ }
  }
  return found;
}
