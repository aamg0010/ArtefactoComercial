'use server';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { profileErrorMessage, profileSchema, type ProfileDraft } from '@/lib/prospecting/profiles';
import { startCompanyJob, isCompanyJobRunning } from '@/lib/jobs/company-jobs';
import { verifyPendingCompanies } from '@/lib/prospecting/verification';
import { rescueRejected } from '@/lib/prospecting/service';
import { runProspecting } from '@/lib/prospecting/service';
import { csvCandidates } from '@/lib/sources/csv';
import { Prisma } from '@prisma/client';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';

const draftCookie = 'rastreo-borrador';
const list = (form: FormData, key: string) => String(form.get(key) ?? '').split(/[;,\n]/).map(item => item.trim()).filter(Boolean);
const safeId = z.string().trim().min(1).max(191).regex(/^[\w-]+$/);

export async function prospectingAction(form: FormData) {
  const session = await auth();
  if (!session?.user?.id || session.user.role === 'DIRECTOR') throw new Error('No autorizado');
  const action = z.enum(['save', 'toggle', 'run', 'delete', 'verify-pending', 'rescue']).parse(form.get('action'));
  let failed = false;
  let detail = '';
  let draft: ProfileDraft | undefined;
  const rawId = String(form.get('profileId') ?? '');
  try {
    const id = rawId ? safeId.parse(rawId) : '';
    if (action === 'verify-pending') {
      startCompanyJob('pending-verification', 'pending', session.user.id, signal => verifyPendingCompanies(prisma, signal));
    } else if (action === 'rescue') {
      await rescueRejected(prisma, safeId.parse(form.get('runId')), z.coerce.number().int().min(0).max(999).parse(form.get('index')));
    } else if (action === 'save') {
      const sources = [...new Set(form.getAll('sources').map(String))];
      draft = { name: String(form.get('name') ?? ''), country: String(form.get('country') ?? ''), provinces: list(form, 'provinces'), comarcas: list(form, 'comarcas'),
        municipalities: list(form, 'municipalities'), keywords: list(form, 'keywords'), cnaeCodes: list(form, 'cnaeCodes'), productLine: String(form.get('productLine') ?? ''),
        sources, maxResults: Number(form.get('maxResults')), active: form.get('active') === 'on' };
      const input = profileSchema.parse({ ...draft, source: sources[0] });
      const product = await prisma.product.findFirst({ where: { line: input.productLine, active: true } });
      if (!product) throw new Error('PRODUCT_INACTIVE');
      const csv = String(form.get('csv') ?? '');
      if (input.sources.includes('csv') && !csv && !id) throw new Error('Falta CSV');
      const data = { ...input, ...(input.sources.includes('csv') && csv ? { csvCandidates: JSON.parse(JSON.stringify(csvCandidates(csv))) as Prisma.InputJsonValue } : {}) };
      if (id) await prisma.searchProfile.update({ where: { id }, data });
      else await prisma.searchProfile.create({ data });
    } else if (action === 'toggle') {
      const profile = await prisma.searchProfile.findUniqueOrThrow({ where: { id } });
      await prisma.searchProfile.update({ where: { id }, data: { active: !profile.active } });
    } else if (action === 'delete') {
      if (!id) throw new Error('Falta perfil');
      if (form.get('confirmDelete') !== 'on') throw new Error('DELETE_NOT_CONFIRMED');
      const profile = await prisma.searchProfile.findUnique({ where: { id }, include: { _count: { select: { runs: true } } } });
      if (profile) {
        if (isCompanyJobRunning('prospecting', id)) throw new Error('PROFILE_RUNNING');
        if (await prisma.sourceRun.count({ where: { profileId: id, finishedAt: null, startedAt: { gt: new Date(Date.now() - 30 * 60_000) } } })) throw new Error('PROFILE_RUNNING');
        // Las empresas encontradas se conservan: Company.discoveryRun pasa a null (onDelete: SetNull) y las ejecuciones se borran en cascada.
        await prisma.$transaction([
          prisma.auditLog.create({ data: { userId: session.user.id, entityType: 'SearchProfile', entityId: id, action: 'DELETE', metadata: { name: profile.name, runs: profile._count.runs } } }),
          prisma.searchProfile.delete({ where: { id } }),
        ]);
      }
    } else {
      if (!id) throw new Error('Falta perfil');
      await prisma.searchProfile.findFirstOrThrow({ where: { id, active: true } });
      startCompanyJob('prospecting', id, session.user.id, async signal => { const runs = await runProspecting(id, { db: prisma, signal }); return { version: runs.length }; }, { timeoutMs: 200_000 });
    }
    if (action !== 'delete') await prisma.auditLog.create({ data: { userId: session.user.id, entityType: 'SearchProfile', entityId: id || 'new', action: action.toUpperCase() } });
  } catch (error) { failed = true; detail = profileErrorMessage(error); }
  // Si falla al crear, se conservan 10 minutos los datos escritos para no tener que repetirlos.
  if (action === 'save' && !rawId) {
    if (failed && draft) cookies().set(draftCookie, JSON.stringify(draft).slice(0, 3800), { maxAge: 600, path: '/rastreo', httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
    else cookies().delete(draftCookie);
  }
  revalidatePath('/rastreo'); revalidatePath('/');
  // Tras «Ejecutar ahora» la página muestra el resumen de esa ejecución.
  const params = new URLSearchParams(failed ? { error: '1', ...(detail ? { detalle: detail.slice(0, 400) } : {}) } : { done: action });
  if (action === 'run' && !failed) params.set('perfil', rawId);
  redirect(`/rastreo?${params.toString()}${failed && action === 'save' ? '#nuevo-perfil' : ''}`);
}
