import type { ProfileDraft } from '@/lib/prospecting/profiles';
import { cookies } from 'next/headers';
import { CompanyName } from '@/app/company-name';
import { liveCompanyNames, withoutPlaceIds } from '@/lib/prospecting/live-names';
import { z } from 'zod';
import { loadContactStatuses } from '@/lib/contact-status-service';
import { ContactBadge } from '@/app/contact-status';
import Link from 'next/link';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { madridDate, madridDayBounds } from '@/lib/dates';
import { einformaCredentials, googlePlacesConfigured, prospectingSimulated, simulationAllowed } from '@/lib/sources';
import { sourceNames } from '@/lib/sources/types';
import { prospectingAction } from './actions';
import type { SearchProfile } from '@prisma/client';
import { osmAttribution } from '@/lib/sources/openstreetmap';
import { SubmitButton } from '../submit-button';
import { ConsejosPerfil, ResumenEjecucion } from './ayuda';

export const dynamic = 'force-dynamic';
const matchSchema = z.array(z.object({ companyId: z.string().max(191).regex(/^[\w-]+$/).optional(), outcome: z.string().optional() }).passthrough());
const placeholders: Record<string, string> = {
  provinces: 'Teruel',
  comarcas: 'Bajo Aragón (opcional, solo clasifica)',
  municipalities: 'Alcañiz; Calanda; Valderrobres',
  keywords: 'bodega; almazara; cárnica',
  cnaeCodes: '1102; 1043',
};
export default async function Prospecting({ searchParams }: { searchParams: { error?: string; detalle?: string; done?: string; ejecucion?: string; contactadas?: string } }) {
  const session = await auth(); const manage = Boolean(session?.user?.id) && session?.user?.role !== 'DIRECTOR';
  const profiles = await prisma.searchProfile.findMany({ orderBy: { createdAt: 'asc' } });
  let draft: ProfileDraft | undefined;
  try { const raw = cookies().get('rastreo-borrador')?.value; if (raw && searchParams.error) draft = JSON.parse(raw) as ProfileDraft; } catch { /* Borrador ilegible: formulario vacío. */ }
  const google = googlePlacesConfigured(); const mockOk = simulationAllowed(); const einforma = Boolean(einformaCredentials());
  // En producción no se ofrece la fuente simulada; Google sin clave se marca como no disponible.
  const availableSources = sourceNames.filter(source => source !== 'mock' || mockOk);
  const lastRuns = searchParams.ejecucion ? await prisma.sourceRun.findMany({ where: { id: { in: searchParams.ejecucion.split(',').slice(0, 10) } }, include: { profile: { select: { name: true } } } }) : [];
  const products = await prisma.product.findMany({ where: { active: true }, orderBy: { line: 'asc' } });
  const runs = await prisma.sourceRun.findMany({ include: { profile: true }, orderBy: { startedAt: 'desc' }, take: 50 });
  const day = madridDate(); const { start, end } = madridDayBounds(day);
  const detection = { detectedAt: { gte: start, lt: end } };
  const [ready, pending, readyCount, pendingCount] = await Promise.all([
    prisma.company.findMany({ where: { ...detection, acceptanceStatus: 'ACCEPTED' }, include: { sourceIdentities: true }, orderBy: { detectedAt: 'desc' }, take: 200 }),
    prisma.company.findMany({ where: { ...detection, acceptanceStatus: 'PENDING' }, include: { sourceIdentities: true }, orderBy: { detectedAt: 'desc' }, take: 200 }),
    prisma.company.count({ where: { ...detection, acceptanceStatus: 'ACCEPTED' } }),
    prisma.company.count({ where: { ...detection, acceptanceStatus: 'PENDING' } }),
  ]);
  const companies = [...ready, ...pending];
  const duplicateIds = [...new Set(runs.filter(run => run.startedAt >= start && run.startedAt < end).flatMap(run => {
    const matches = matchSchema.safeParse(run.matches);
    return matches.success ? matches.data.filter(m => m.outcome === 'DUPLICATE' && m.companyId).map(m => m.companyId!) : [];
  }))];
  const existingMatches = duplicateIds.length ? await prisma.company.findMany({ where: { id: { in: duplicateIds } }, include: { sourceIdentities: true } }) : [];
  const statuses = await loadContactStatuses(prisma, [...companies.map(c => c.id), ...duplicateIds]);
  const liveNames = await liveCompanyNames([...companies, ...existingMatches]);
  const hidden = ready.filter(c => ['red', 'gray'].includes(statuses.get(c.id)!.color)).length;
  const editor = (profile?: SearchProfile, draft?: ProfileDraft) => <form action={prospectingAction} className="grid gap-3 md:grid-cols-2">
    <input type="hidden" name="profileId" value={profile?.id ?? ''}/>
    <label>Nombre del perfil<input name="name" required defaultValue={(profile ?? draft)?.name}/></label>
    <label>País<select name="country" defaultValue={(profile ?? draft)?.country ?? 'ES'}><option value="ES">España</option><option value="CO">Colombia</option></select></label>
    {([['provinces', 'Provincias'], ['comarcas', 'Comarcas'], ['municipalities', 'Municipios'], ['keywords', 'Sector / palabras clave'], ['cnaeCodes', 'Códigos CNAE / CIIU (opcional)']] as const).map(([key, label]) => <label key={key}>{label}<input name={key} required={['provinces', 'municipalities', 'keywords'].includes(key)} placeholder={placeholders[key]} defaultValue={(profile ?? draft)?.[key]?.join('; ')}/></label>)}
    <label>Línea de producto<select name="productLine" defaultValue={(profile ?? draft)?.productLine ?? products[0]?.line}>{products.map(product => <option value={product.line} key={product.id}>{product.line}</option>)}</select></label>
    <fieldset><legend>Fuentes</legend>{availableSources.map(source => <label className="mr-3 inline-block" key={source}><input className="mr-1 w-auto" type="checkbox" name="sources" value={source} defaultChecked={(!profile && draft?.sources?.length ? draft.sources : profile ? profile.sources.length ? profile.sources : [profile.source] : google || mockOk ? ['openstreetmap', 'google-places'] : ['openstreetmap']).includes(source)}/>{source}{['apollo', 'linkedin-export'].includes(source) ? ' (pendiente)' : source === 'rues' ? ' (Colombia, por departamento y CIIU)' : source === 'einforma' ? (einforma ? ' (por nombre y provincia)' : ' (sin credenciales)') : source === 'google-places' && !google ? (mockOk ? ' (sin clave: simulado)' : ' (sin clave: no disponible)') : source === 'mock' ? ' (simulada, solo pruebas)' : ''}</label>)}</fieldset>
    <label>Máximo de resultados<input name="maxResults" type="number" min="1" max="200" defaultValue={(profile ?? draft)?.maxResults || 6} required/></label>
    <label>CSV corporativo (sólo fuente csv)<textarea name="csv" placeholder="empresa,municipio,provincia,pais,web,telefono"/></label>
    <label><input name="active" type="checkbox" className="mr-2 w-auto" defaultChecked={(profile ?? draft)?.active ?? true}/>Activo</label>
    <p className="text-sm">Separa listas con punto y coma. Datos sólo de empresas: sin nombres ni canales personales. Mira los consejos de arriba antes de crear el perfil.</p>
    <SubmitButton name="action" value="save" pendingText="Guardando…">{profile ? 'Guardar cambios' : 'Crear perfil'}</SubmitButton>
  </form>;
  return <main className="mx-auto max-w-6xl space-y-6 p-5">
    <h1 className="page-title">Rastreo</h1>
    {prospectingSimulated() && <p role="status" className="bg-amber-100 p-3">Rastreo en modo simulado</p>}
    {!google && !mockOk && <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Google Places no está configurado (falta la clave): las búsquedas usan OpenStreetMap y CSV. No se inventa ninguna empresa.</p>}
    {lastRuns.length > 0 && <ResumenEjecucion runs={lastRuns}/>}
    <p>OpenStreetMap consulta datos reales y públicos de empresas. <a className="font-medium hover:underline" href="https://www.openstreetmap.org/copyright" rel="noreferrer" target="_blank">{osmAttribution}</a></p>
    {searchParams.error && searchParams.detalle && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">No se pudo guardar: <b>{searchParams.detalle}</b></p>}
    {searchParams.error && !searchParams.detalle && <p role="alert">No se pudo completar la operación. Revisa los campos, permisos y el historial.</p>}
    {searchParams.done === 'delete' && <p role="status">Perfil eliminado. Las empresas que encontró siguen en Empresas.</p>}
    {searchParams.done === 'save' && <p role="status">Perfil guardado.</p>}
    {searchParams.done && !['delete', 'save'].includes(searchParams.done) && <p role="status">Operación completada. Consulta el historial para ver los resultados.</p>}
    <section id="nuevo-perfil" aria-label="Nuevo perfil" className="card p-4"><h2 className="text-lg font-semibold">Nuevo perfil</h2>{manage && <div className="my-3"><ConsejosPerfil/></div>}{manage ? editor(undefined, draft) : <p>Sólo administración puede crear o editar perfiles.</p>}</section>
    <section aria-label="Perfiles"><h2 className="text-lg font-semibold">Perfiles de búsqueda</h2>{profiles.map(profile => <article aria-label={profile.name} key={profile.id} className="my-3 card p-4">
      <h3 className="font-semibold">{profile.name}</h3><p>{profile.active ? 'Activo' : 'Inactivo'} · {(profile.sources.length ? profile.sources : [profile.source]).join(' + ')} · {profile.country} · Máximo {profile.maxResults}</p>
      <p>{profile.municipalities.join(', ')} · {profile.keywords.join(', ')}</p>
      <form action={prospectingAction} className="my-2 flex flex-wrap items-center gap-2"><input type="hidden" name="profileId" value={profile.id}/><SubmitButton name="action" value="toggle" disabled={!manage} pendingText="Guardando…">{profile.active ? 'Desactivar' : 'Activar'}</SubmitButton><SubmitButton name="action" value="run" disabled={!profile.active || session?.user?.role === 'DIRECTOR'} pendingText="Buscando empresas…" notice="Buscando empresas en las fuentes del perfil. Puede tardar uno o dos minutos (OpenStreetMap hace una búsqueda por municipio): no cierres ni recargues la página. Al terminar verás el resumen arriba.">Ejecutar ahora</SubmitButton></form>
      {!profile.active && <p className="text-sm text-slate-500">Activa el perfil para poder ejecutarlo.</p>}
      {manage && <details><summary>Editar perfil</summary>{editor(profile)}</details>}
      {manage && <details className="mt-2"><summary className="text-red-800">Eliminar perfil</summary><form action={prospectingAction} className="my-2 space-y-2"><input type="hidden" name="profileId" value={profile.id}/><label className="block"><input type="checkbox" name="confirmDelete" required className="mr-2 w-auto"/>Entiendo que se borra el perfil «{profile.name}» y su historial de ejecuciones. Las empresas que encontró se conservan en Empresas.</label><SubmitButton name="action" value="delete" className="bg-red-700" pendingText="Eliminando…">Eliminar perfil</SubmitButton></form></details>}
    </article>)}</section>
    <section aria-label="Detectadas hoy" className="card p-4"><h2 className="text-lg font-semibold">Detectadas hoy ({readyCount + pendingCount}) · {day}</h2>
      {existingMatches.length > 0 && <section aria-label="Coincidencias con empresas existentes"><h3 className="font-semibold">Ya estaban en la base ({existingMatches.length})</h3><ul>{existingMatches.map(company => <li key={company.id}><Link className="underline" href={`/empresas/${company.id}`}><CompanyName company={company} names={liveNames}/></Link><ContactBadge status={statuses.get(company.id)!}/></li>)}</ul></section>}
      {(['ACCEPTED', 'PENDING'] as const).map(status => {
        const rows = companies.filter(company => company.acceptanceStatus === status && (status !== 'ACCEPTED' || searchParams.contactadas === '1' || !['red', 'gray'].includes(statuses.get(company.id)!.color))); const label = status === 'ACCEPTED' ? 'Listas para trabajar' : 'Pendientes de aceptar';
        const count = status === 'ACCEPTED' ? readyCount : pendingCount;
        return <section key={status} aria-label={label}><h3 className="font-semibold">{label} ({rows.length})</h3>
          {status === 'ACCEPTED' && hidden > 0 && <Link className="my-2 block underline" href={searchParams.contactadas === '1' ? '/rastreo' : '/rastreo?contactadas=1'}>{searchParams.contactadas === '1' ? 'Ocultar las contactadas' : `Ver también las contactadas (${hidden})`}</Link>}
          {count > (status === 'ACCEPTED' ? ready.length : pending.length) && <p>Se muestran las 200 más recientes de este grupo antes de filtrar por contacto.</p>}
          <ul>{rows.map(company => <li className="my-2" key={company.id}><Link className="font-medium hover:underline" prefetch={false} href={`/empresas/${company.id}`}><CompanyName company={company} names={liveNames}/></Link><ContactBadge status={statuses.get(company.id)!}/> · {company.city ?? 'Ubicación por verificar'} · {company.source} · {company.researchQueuedAt ? 'Investigación en cola' : status === 'PENDING' ? 'Revisión humana requerida' : 'Sin investigación pendiente'} {company.sourceIdentities.filter(source => source.attribution).map(source => <a key={source.id} className="ml-2 font-medium hover:underline" href="https://www.openstreetmap.org/copyright">{source.attribution}</a>)}</li>)}</ul></section>;
      })}
    </section>
    <section aria-label="Historial de ejecuciones" className="overflow-x-auto card p-4"><h2 className="text-lg font-semibold">Historial de ejecuciones</h2>
      <table className="w-full text-left"><thead><tr>{['Perfil / fuente', 'Inicio / fin', 'Estado', 'Candidatas', 'Nuevas', 'Duplicadas', 'Suprimidas', 'Errores', 'Consultas / coincidencias'].map(label => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{runs.map(run => <tr key={run.id}><td>{run.profile.name} · {run.source}</td><td>{run.startedAt.toISOString()}<br/>{run.finishedAt?.toISOString() ?? 'En curso'}</td><td>{run.status}</td><td>{run.candidates}</td><td>{run.created}</td><td>{run.duplicates}</td><td>{run.suppressed}</td><td>{run.errors}</td><td><details><summary>Ver registro</summary><pre className="whitespace-pre-wrap text-xs">{withoutPlaceIds(JSON.stringify({ queries: run.queries, matches: run.matches, errors: run.errorCodes }, null, 2))}</pre></details></td></tr>)}</tbody>
      </table>
    </section>
  </main>;
}
