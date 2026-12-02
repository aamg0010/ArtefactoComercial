import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { liveCompanyNames, displayCompanyName } from './lib/prospecting/live-names';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { investigateCompany, generateCompanyScript, approveCompanyScript, applySuggestedPriority, updatePendingScriptEmails } from './lib/research/service';
import { setCompanyCadenceStatus } from './lib/cadence';
import { isSafeTestDatabase } from './lib/test-database';
import { completeTask } from './lib/tasks';
import prospects from '../data/prospectos.json';
import { runProspecting as runProspectingReal, rescueRejected } from './lib/prospecting/service';
import { sourceAdapter } from './lib/sources';
import type { CandidateCompany, SourceAdapter } from './lib/sources/types';
import { OpenStreetMapAdapter, OverpassGate, DatabaseOverpassGate, osmAttribution } from './lib/sources/openstreetmap';
import { acceptCompany, prepareAcceptance, discardCompany } from './lib/prospecting/acceptance';
import { runResearchBatch } from './lib/research/batch';
import { isSuppressed } from './lib/suppression';

const runProspecting: typeof runProspectingReal = (id, options = {}) => runProspectingReal(id, { crawl: async () => ({ sources: [{ id: 'web-1', url: 'https://fixture.invalid', date: new Date().toISOString(), text: 'Servicios empresariales para clientes del municipio de Alcañiz. Información corporativa contrastada.' }], note: 'Fixture sin red' }), ...options });
const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const enabled = isSafeTestDatabase(url, process.env.DATABASE_URL);
// An unsafe URL never reaches Prisma or a seed subprocess, including skipped hooks.
const prisma = enabled ? new PrismaClient({ datasources: { db: { url } } }) : undefined;
const env = { ...process.env, DATABASE_URL: url, SEED_ADMIN_PASSWORD: 'integration-admin', SEED_SALES_PASSWORD: 'integration-sales' };
// Use TypeScript's CJS transform for subprocesses: the tsx CLI calls os.userInfo(),
// which is unavailable in restricted Windows sessions. Execute the same source.
const typescriptRunner = `
  const fs = require('node:fs');
  const ts = require('typescript');
  require.extensions['.ts'] = (module, filename) => {
    const source = fs.readFileSync(filename, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    });
    module._compile(outputText, filename);
  };
  process.argv = [process.execPath, ...process.argv.slice(1)];
  require(require('node:path').resolve(process.argv[1]));
`;
const runTypescript = (file: string, args: string[] = []) =>
  run(process.execPath, ['-e', typescriptRunner, file, ...args], { env });
const seed = () => runTypescript('prisma/seed-real.ts');

describe.runIf(enabled)('integración sobre base aislada', () => {
  const db = prisma!;
  const cadenceIds: string[] = [];
  const taskIds: string[] = [];
  const companyIds: string[] = [];
  const profileIds: string[] = [];
  let tempDirectory: string;
  let caspeStage: string;

  beforeAll(async () => {
    vi.stubEnv('LLM_PROVIDER', 'mock');
    vi.stubEnv('GOOGLE_PLACES_API_KEY', '');
    vi.stubEnv('E2E_WEBSITE_MOCK', '1');
    // This suite owns only the explicitly validated disposable database.
    await db.company.deleteMany();
    await db.sourceThrottle.deleteMany();
    await db.companySource.deleteMany();
    await db.sourceRun.deleteMany();
    await db.searchProfile.deleteMany();
    await db.cadence.deleteMany();
    await db.suppressionList.deleteMany();
    await seed();
    tempDirectory = await mkdtemp(join(process.cwd(), '.integration-test-'));
    caspeStage = (await db.company.findUniqueOrThrow({ where: { sourceId: 'cooperativa-ganadera-de-caspe' } })).pipelineStage;
  }, 60_000);

  afterEach(async () => {
    if (profileIds.length) {
      await db.company.deleteMany({ where: { discoveryRun: { profileId: { in: profileIds } } } });
      await db.searchProfile.deleteMany({ where: { id: { in: profileIds.splice(0) } } });
      await db.companySource.deleteMany();
      await db.suppressionList.deleteMany({ where: { reason: 'prospecting-test' } });
    }
    await db.task.deleteMany({ where: { id: { in: taskIds.splice(0) } } });
    await db.companyCadence.deleteMany({ where: { cadenceId: { in: cadenceIds } } });
    await db.cadence.deleteMany({ where: { id: { in: cadenceIds.splice(0) } } });
    await db.company.deleteMany({ where: { id: { in: companyIds.splice(0) } } });
    const caspe = await db.company.findUniqueOrThrow({ where: { sourceId: 'cooperativa-ganadera-de-caspe' } });
    await db.suppressionList.deleteMany({ where: { companyId: caspe.id } });
    await db.company.update({ where: { id: caspe.id }, data: { pipelineStage: caspeStage } });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
    if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
  });

  // Clone Caspe's actual seeded cadence, preserving its script and real steps.
  // Each test owns a unique cadence; none exist during the initial 79-task count.
  async function caspeTask() {
    const company = await db.company.findUniqueOrThrow({ where: { sourceId: 'cooperativa-ganadera-de-caspe' } });
    const original = await db.companyCadence.findFirstOrThrow({
      where: { companyId: company.id, cadence: { name: 'Seed cooperativa-ganadera-de-caspe' } },
      include: { cadence: { include: { steps: { orderBy: { dayOffset: 'asc' } } } } },
    });
    const cadence = await db.cadence.create({
      data: { name: `test-caspe-${randomUUID()}`, steps: { create: original.cadence.steps.map(({ dayOffset, type, action }) => ({ dayOffset, type, action })) } },
      include: { steps: { orderBy: { dayOffset: 'asc' } } },
    });
    cadenceIds.push(cadence.id);
    const cc = await db.companyCadence.create({
      data: { companyId: company.id, cadenceId: cadence.id, scriptId: original.scriptId, startDate: original.startDate },
    });
    const first = cadence.steps.find(step => step.type === 'CALL')!;
    const next = cadence.steps.find(step => step.dayOffset > first.dayOffset)!;
    // Leave the second step absent so the result must actually generate it.
    for (const step of cadence.steps.filter(step => step.id !== next.id)) {
      await db.task.create({ data: {
        companyId: company.id, companyCadenceId: cc.id, cadenceStepId: step.id,
        scriptId: original.scriptId, type: step.type, title: step.action,
        dueAt: new Date(original.startDate.getTime() + (step.dayOffset - 1) * 86_400_000),
      } });
    }
    const task = await db.task.findUniqueOrThrow({ where: { companyId_cadenceStepId: { companyId: company.id, cadenceStepId: first.id } } });
    return { company, cc, task, next };
  }

  it('el seed limpio genera 79 tareas con la distribución y fechas esperadas', async () => {
    const tasks = await db.task.findMany({ include: { company: true, companyCadence: { include: { cadence: true } } } });
    const expected: Record<string, number> = {
      'la-calandina-s-coop': 6, 'cooperativa-ganadera-de-caspe': 6,
      'la-chipranesca-s-c-l': 6, 'pastores-grupo-cooperativo': 6, 'aceites-impelte': 4,
    };
    const groups = Object.values(tasks.reduce<Record<string, { company: string; cadence: string; count: number }>>((all, task) => {
      const key = `${task.companyId}/${task.companyCadence?.cadence.name ?? 'sin cadencia'}`;
      all[key] ??= { company: task.company.sourceId!, cadence: task.companyCadence?.cadence.name ?? 'sin cadencia', count: 0 };
      all[key].count++;
      return all;
    }, {}));
    if (tasks.length !== 79) console.table(groups);
    expect(tasks).toHaveLength(79);
    expect(groups).toHaveLength(56);
    for (const group of groups) expect(group.count, `${group.company}: ${group.cadence}`).toBe(expected[group.company] ?? 1);
    const dated = tasks.filter(task => task.dueAt?.toISOString() === '2026-11-23T00:00:00.000Z');
    expect(dated.map(task => task.company.sourceId)).toEqual(expect.arrayContaining(['la-calandina-s-coop', 'cooperativa-ganadera-de-caspe']));
    expect(await db.company.count()).toBe(56);
    expect(await db.script.count()).toBe(5);
    expect(await db.opportunity.count()).toBe(121);
    expect(await db.searchProfile.count({ where: { active: false } })).toBe(3);
  });

  it('el seed extrae las seis webs y no verifica contactos que sólo tienen web', async () => {
    for (const [sourceId, domain] of [
      ['limabril-s-l', 'limabril.com'], ['cooperativa-ganadera-de-caspe', 'ganaderacaspe.com'],
      ['pastores-grupo-cooperativo', 'grupopastores.coop'], ['grupo-arcoiris', 'grupoarcoiris.com'],
      ['venta-d-aubert', 'ventadaubert.com'], ['la-calandina-s-coop', 'lacalandina.com'],
    ]) {
      expect(await db.company.findUniqueOrThrow({ where: { sourceId } })).toMatchObject({ website: `https://${domain}`, normalizedDomain: domain });
    }
    for (const sourceId of ['limabril-s-l', 'pastores-grupo-cooperativo']) {
      expect(await db.contact.findUniqueOrThrow({ where: { id: `contact-${sourceId}` } })).toMatchObject({ email: null, phone: null, verified: false });
    }
  });

  it('import:sheet extrae webs y conserva una web ya informada', async () => {
    const cases = [
      ['limabril-s-l', 'limabril.com'], ['cooperativa-ganadera-de-caspe', 'ganaderacaspe.com'],
      ['pastores-grupo-cooperativo', 'grupopastores.coop'], ['grupo-arcoiris', 'grupoarcoiris.com'],
      ['venta-d-aubert', 'ventadaubert.com'], ['la-calandina-s-coop', 'lacalandina.com'],
    ];
    const rows: string[][] = [['id', 'empresa', 'contacto_corporativo']];
    for (const [id] of cases) {
      const original = prospects.find(item => item.id === id)!;
      const company = await db.company.create({ data: { sourceId: `web-test-${id}`, name: `Prueba ${original.empresa}`, normalizedName: randomUUID(), country: 'ES' } });
      companyIds.push(company.id);
      rows.push([company.sourceId!, company.name, original.contacto.texto]);
    }
    const existing = await db.company.create({ data: { sourceId: 'web-test-existing', name: 'Web existente', normalizedName: randomUUID(), country: 'ES', website: 'https://elegida.example.test', normalizedDomain: 'elegida.example.test' } });
    companyIds.push(existing.id); rows.push([existing.sourceId!, existing.name, 'sustituta.example.test']);
    const file = join(tempDirectory, 'webs.csv');
    await writeFile(file, rows.map(row => row.map(value => `"${value.replaceAll('"', '""')}"`).join(',')).join('\n'));
    await runTypescript('scripts/import-sheet.ts', [file]);
    for (const [id, domain] of cases) {
      const company = await db.company.findUniqueOrThrow({ where: { sourceId: `web-test-${id}` }, include: { contacts: true } });
      expect(company).toMatchObject({ website: `https://${domain}`, normalizedDomain: domain });
      if (id === 'limabril-s-l' || id === 'pastores-grupo-cooperativo') expect(company.contacts[0]).toMatchObject({ email: null, phone: null, verified: false });
    }
    expect(await db.company.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({ website: 'https://elegida.example.test', normalizedDomain: 'elegida.example.test' });
  }, 30_000);

  it('import:sheet casa el municipio sin acentos ni mayúsculas tras permitir homónimas', async () => {
    const company = await db.company.create({ data: { name: 'Importación homónima', normalizedName: 'importacion homonima', country: 'ES', city: 'Alcañiz' } });
    const other = await db.company.create({ data: { name: 'Importación homónima', normalizedName: 'importacion homonima', country: 'ES', city: 'Caspe' } });
    companyIds.push(company.id, other.id);
    const file = join(tempDirectory, 'city.csv');
    await writeFile(file, 'empresa,municipio,estado\nImportacion homonima,ALCANIZ,Contactado\n');
    await runTypescript('scripts/import-sheet.ts', [file]);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).pipelineStage).toBe('CONTACTING');
    expect((await db.company.findUniqueOrThrow({ where: { id: other.id } })).pipelineStage).toBe('DETECTED');
    expect(await db.company.count({ where: { normalizedName: 'importacion homonima' } })).toBe(2);
  }, 30_000);

  it('importa un cambio de estado desde CSV con id', async () => {
    const file = join(tempDirectory, 'state.csv');
    await writeFile(file, 'id,empresa,estado,prioridad,provincia,municipio,comarca,sector,contacto_corporativo,proxima_accion,fecha_proxima_accion\nla-calandina-s-coop,La Calandina S. Coop.,Contactado,A,Teruel,Calanda,Bajo Aragón,Cooperativa,info@lacalandina.com,Llamar,2026-12-01\n');
    await runTypescript('scripts/import-sheet.ts', [file]);
    expect(await db.company.findUniqueOrThrow({ where: { sourceId: 'la-calandina-s-coop' } })).toMatchObject({ pipelineStage: 'CONTACTING', priority: 'A', nextAction: 'Llamar', nextActionAt: new Date('2026-12-01T00:00:00Z') });
  }, 30_000);

  it('importa la hoja compartida sin id, con cabeceras acentuadas y fecha dd/mm/aaaa', async () => {
    const company = await db.company.findUniqueOrThrow({ where: { sourceId: 'la-calandina-s-coop' } });
    const file = join(tempDirectory, 'sheet.csv');
    await writeFile(file, 'Prioridad,Empresa,Municipio,Comarca,Provincia,Sector,Encaje try!,Ángulo de entrada,Contacto corporativo,Estado,Próxima acción,Fecha,Fuente\nB,LA CALANDINA S COOP,Calanda,Bajo Aragón,Teruel,Agro,Ganadex,Entrada,info@lacalandina.com verificar,Reunión agendada,Trabajo comercial,01/12/2026,Hoja\n');
    await runTypescript('scripts/import-sheet.ts', [file]);
    expect(await db.company.findUniqueOrThrow({ where: { id: company.id } })).toMatchObject({ priority: 'B', pipelineStage: 'MEETING', comarca: 'Bajo Aragón', region: 'Teruel', city: 'Calanda', sector: 'Agro', nextAction: 'Trabajo comercial', nextActionAt: new Date('2026-12-01T00:00:00Z') });
    expect(await db.company.count()).toBe(56);
    expect(await db.contact.findFirstOrThrow({ where: { companyId: company.id, fullName: 'Contacto general' } })).toMatchObject({ email: 'info@lacalandina.com', verified: false });
  }, 30_000);

  it('el seed doble conserva el número de tareas y el estado comercial importado', async () => {
    const count = await db.task.count();
    await db.company.update({ where: { sourceId: 'la-calandina-s-coop' }, data: { website: 'https://web-informada.example.test' } });
    await seed();
    expect(await db.task.count()).toBe(count);
    expect(await db.company.findUniqueOrThrow({ where: { sourceId: 'la-calandina-s-coop' } })).toMatchObject({ pipelineStage: 'MEETING', priority: 'B', nextAction: 'Trabajo comercial', nextActionAt: new Date('2026-12-01T00:00:00Z') });
    expect(await db.company.count()).toBe(56);
    expect(await db.script.count()).toBe(5);
    expect(await db.opportunity.count()).toBe(121);
    expect((await db.company.findUniqueOrThrow({ where: { sourceId: 'la-calandina-s-coop' } })).website).toBe('https://web-informada.example.test');
  }, 60_000);

  it.each(['No contesta', 'Buzón', 'Contactado'])('%s genera el siguiente paso real de Caspe y mantiene ACTIVE', async result => {
    const { company, cc, task, next } = await caspeTask();
    await completeTask(db, task.id, result);
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: 'COMPLETED', result });
    expect(await db.activity.count({ where: { taskId: task.id, result, type: 'CALL' } })).toBe(1);
    expect((await db.companyCadence.findUniqueOrThrow({ where: { id: cc.id } })).status).toBe('ACTIVE');
    expect(await db.task.findUniqueOrThrow({ where: { companyId_cadenceStepId: { companyId: company.id, cadenceStepId: next.id } } })).toMatchObject({ status: 'PENDING', companyCadenceId: cc.id });
    if (result === 'Contactado') expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).pipelineStage).toBe('CONTACTING');
  });

  it.each(['Interesado', 'Reunión agendada'])('%s pausa la cadencia real de Caspe y cancela todas sus pendientes', async result => {
    const { company, cc, task } = await caspeTask();
    await completeTask(db, task.id, result);
    expect((await db.companyCadence.findUniqueOrThrow({ where: { id: cc.id } })).status).toBe('PAUSED');
    expect(await db.task.count({ where: { companyCadenceId: cc.id, status: 'PENDING' } })).toBe(0);
    expect(await db.activity.count({ where: { taskId: task.id, result } })).toBe(1);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).pipelineStage).toBe(result === 'Reunión agendada' ? 'MEETING' : 'CONTACTING');
  });

  it('No interesado finaliza la cadencia de Caspe y deja la empresa LOST', async () => {
    const { company, cc, task } = await caspeTask();
    await completeTask(db, task.id, 'No interesado');
    expect((await db.companyCadence.findUniqueOrThrow({ where: { id: cc.id } })).status).toBe('FINISHED');
    expect(await db.task.count({ where: { companyCadenceId: cc.id, status: 'PENDING' } })).toBe(0);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).pipelineStage).toBe('LOST');
    expect(await db.activity.count({ where: { taskId: task.id, result: 'No interesado' } })).toBe(1);
  });

  it('Baja suprime Caspe y cancela sus tareas con y sin cadencia', async () => {
    const { company, cc, task } = await caspeTask();
    const standalone = await db.task.create({ data: { companyId: company.id, type: 'FOLLOW_UP', title: 'Sin cadencia' } });
    taskIds.push(standalone.id);
    await completeTask(db, task.id, 'Baja');
    expect(await db.suppressionList.findFirst({ where: { companyId: company.id } })).not.toBeNull();
    expect(await db.task.count({ where: { companyId: company.id, status: 'PENDING' } })).toBe(0);
    expect((await db.task.findUniqueOrThrow({ where: { id: standalone.id } })).status).toBe('CANCELLED');
    expect((await db.companyCadence.findUniqueOrThrow({ where: { id: cc.id } })).status).toBe('PAUSED');
    expect(await db.activity.count({ where: { taskId: task.id, result: 'Baja' } })).toBe(1);
  });

  it('reutiliza el doble clic y registra una sola Activity', async () => {
    const { task } = await caspeTask();
    await completeTask(db, task.id, 'Contactado');
    expect((await completeTask(db, task.id, 'Contactado')).id).toBe(task.id);
    expect(await db.activity.count({ where: { taskId: task.id } })).toBe(1);
    expect(await db.activity.count({ where: { taskId: task.id } })).toBe(1);
  });

  it.each(['PAUSED', 'FINISHED'] as const)('%s cancela pendientes de hoy y conserva las completadas', async status => {
    const { cc, task } = await caspeTask();
    const other = await db.task.findFirstOrThrow({ where: { companyCadenceId: cc.id, id: { not: task.id } } });
    await db.task.update({ where: { id: other.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
    await db.$transaction(tx => setCompanyCadenceStatus(tx, cc.id, status));
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('CANCELLED');
    expect((await db.task.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('COMPLETED');
    expect(await db.task.count({ where: { companyCadenceId: cc.id, status: 'PENDING' } })).toBe(0);
  });

  it('borrar una empresa elimina sus tareas y actividades en cascada', async () => {
    const company = await db.company.create({ data: { name: 'Cascade test', normalizedName: randomUUID(), country: 'ES' } });
    companyIds.push(company.id);
    const task = await db.task.create({ data: { companyId: company.id, type: 'FOLLOW_UP', title: 'Cascada' } });
    await completeTask(db, task.id, 'Contactado');
    expect(await db.activity.findFirst({ where: { taskId: task.id, type: 'NOTE' } })).not.toBeNull();
    await db.company.delete({ where: { id: company.id } });
    expect(await db.task.findUnique({ where: { id: task.id } })).toBeNull();
    expect(await db.activity.count({ where: { companyId: company.id } })).toBe(0);
  });

  it('investiga y puntúa sin cambiar prioridad, versiona y aprueba un guion sin duplicar tareas', async () => {
    const company = await db.company.create({ data: { name: 'Empresa de pruebas', normalizedName: randomUUID(), country: 'ES', sector: 'Industria', comarca: 'Bajo Aragón', priority: 'C', nextActionAt: new Date('2026-11-23T00:00:00Z') } });
    companyIds.push(company.id);
    const first = await investigateCompany(db, company.id);
    const second = await investigateCompany(db, company.id);
    expect([first.version, second.version]).toEqual([1, 2]);
    expect(await db.researchReport.count({ where: { companyId: company.id } })).toBe(2);
    expect(first.score?.total).toBeGreaterThanOrEqual(0); expect(first.score?.total).toBeLessThanOrEqual(100);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).priority).toBe('C');
    const actor = await db.user.findUniqueOrThrow({ where: { email: 'comercial@try.company' } });
    await applySuggestedPriority(db, company.id, actor.id);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).priority).toBe(second.score!.suggestedPriority);
    const draft = await generateCompanyScript(db, company.id);
    expect(draft).toMatchObject({ author: 'IA', status: 'BORRADOR', version: 1 });
    expect((await generateCompanyScript(db, company.id)).id).toBe(draft.id);
    expect(await db.task.count({ where: { companyId: company.id } })).toBe(0);
    expect(await db.companyCadence.count({ where: { companyId: company.id } })).toBe(0);
    await approveCompanyScript(db, draft.id, actor.id);
    expect(await db.task.count({ where: { scriptId: draft.id, assigneeId: actor.id } })).toBe(6);
    expect(await db.task.count({ where: { scriptId: draft.id, dueAt: new Date('2026-11-23T00:00:00Z') } })).toBe(2);
    await approveCompanyScript(db, draft.id, actor.id);
    expect(await db.task.count({ where: { scriptId: draft.id } })).toBe(6);
    expect((await db.script.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('APPROVED');
    expect(await db.aiRun.count({ where: { companyId: company.id, provider: 'mock', success: true } })).toBe(3);
    const regenerated = await generateCompanyScript(db, company.id);
    expect(regenerated).toMatchObject({ status: 'BORRADOR', version: 2 });
    const emails = await db.task.findMany({ where: { companyId: company.id, type: 'EMAIL' }, orderBy: { dueAt: 'asc' } });
    await db.emailDispatch.create({ data: { taskId: emails[0].id, companyId: company.id, status: 'SENT', approvedBy: actor.email, contentHash: 'test', sentAt: new Date() } });
    await db.emailDispatch.create({ data: { taskId: emails[1].id, companyId: company.id, status: 'PROCESSING', approvedBy: actor.email, contentHash: 'test' } });
    const before = await db.task.findMany({ where: { companyId: company.id }, orderBy: { id: 'asc' } });
    expect(await updatePendingScriptEmails(db, company.id, regenerated.id, actor.id)).toBe(1);
    const after = await db.task.findMany({ where: { companyId: company.id }, orderBy: { id: 'asc' } });
    expect(after.map(t => [t.id, t.dueAt, t.companyCadenceId, t.cadenceStepId, t.status])).toEqual(before.map(t => [t.id, t.dueAt, t.companyCadenceId, t.cadenceStepId, t.status]));
    expect(after.filter(t => t.scriptId === regenerated.id).map(t => t.id)).toEqual([emails[2].id]);
    expect(await db.auditLog.findFirst({ where: { entityId: regenerated.id, action: 'UPDATE_PENDING_EMAIL_TEXTS' } })).toMatchObject({ userId: actor.id });
    expect(await db.companyCadence.count({ where: { companyId: company.id } })).toBe(1);
  });

  it('una empresa suprimida no genera el siguiente paso al registrar un resultado', async () => {
    const { company, task, next } = await caspeTask();
    await db.suppressionList.create({ data: { companyId: company.id, reason: 'Test' } });
    await completeTask(db, task.id, 'No contesta');
    expect(await db.task.count({ where: { companyId: company.id, cadenceStepId: next.id } })).toBe(0);
  });

  it.each(['companyId', 'email', 'phone'] as const)('aprobar no genera tareas para una empresa suprimida por %s', async identifier => {
    const company = await db.company.create({ data: { name: 'Empresa suprimida', normalizedName: randomUUID(), country: 'ES', sector: 'Industria' } });
    companyIds.push(company.id);
    await db.contact.create({ data: { companyId: company.id, fullName: 'Contacto general', email: `${company.id}@example.test`, phone: `phone-${company.id}` } });
    await db.suppressionList.create({ data: { reason: 'Test', ...(identifier === 'companyId' ? { companyId: company.id } : identifier === 'email' ? { email: `${company.id}@example.test` } : { phone: `phone-${company.id}` }) } });
    await investigateCompany(db, company.id);
    const draft = await generateCompanyScript(db, company.id);
    await approveCompanyScript(db, draft.id);
    expect(await db.task.count({ where: { companyId: company.id } })).toBe(0);
    expect((await db.companyCadence.findFirstOrThrow({ where: { companyId: company.id } })).status).toBe('PAUSED');
  });

  async function prospectingProfile(maxResults = 3) {
    const profile = await db.searchProfile.create({ data: { name: 'Perfil de pruebas', active: true, country: 'ES', provinces: ['Teruel'], comarcas: ['Bajo Aragón'], municipalities: ['Alcañiz'], keywords: ['proveedor de pruebas'], cnaeCodes: [], productLine: 'Athenea', source: 'google-places', maxResults } });
    profileIds.push(profile.id); return profile;
  }
  function osmFixture() {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ elements: [{ type: 'way', id: 321, tags: { name: 'Taller Común S.L.', website: 'https://taller.example.test', phone: '978000111', email: 'info@taller.example.test', shop: 'car_repair' } }] })));
    return new OpenStreetMapAdapter({ fetcher, gate: new OverpassGate(vi.fn().mockResolvedValue(undefined), () => 0) });
  }
  async function googlePendingFixture() {
    const profile = await prospectingProfile(2);
    const candidate: CandidateCompany = { name: 'Nombre Google no almacenable', city: 'Alcañiz', province: 'Teruel', country: 'ES', address: 'Dirección Google', website: 'https://web-propia.example.test', corporatePhone: '978999999', category: 'company', source: 'google-places', sourceRef: `google-${randomUUID()}`, sourceUrl: 'https://www.google.com/maps', simulated: false };
    const adapter: SourceAdapter = { id: 'google-places', search: async () => [candidate] };
    const [run] = await runProspecting(profile.id, { db, adapter });
    expect(run.errors).toBe(0);
    const company = await db.company.findFirstOrThrow({ where: { discoveryRunId: run.id } });
    return { profile, candidate, adapter, company };
  }
  it('OSM simulado guarda nombre, web y atribución con identidad de fuente', async () => {
    const profile = await prospectingProfile();
    await db.searchProfile.update({ where: { id: profile.id }, data: { sources: ['openstreetmap'] } });
    const [run] = await runProspecting(profile.id, { db, adapters: { openstreetmap: osmFixture() } });
    expect(run).toMatchObject({ created: 1, errors: 0 });
    const company = await db.company.findFirstOrThrow({ where: { discoveryRunId: run.id }, include: { sourceIdentities: true } });
    expect(company).toMatchObject({ name: 'Taller Común S.L.', website: 'https://taller.example.test/', email: 'info@taller.example.test', acceptanceStatus: 'PENDING' });
    expect(company.sourceDetail).toContain(osmAttribution); expect(company.sourceIdentities[0]).toMatchObject({ source: 'openstreetmap', sourceRef: 'way/321', attribution: osmAttribution });
    expect(await db.task.count({ where: { companyId: company.id } })).toBe(0);
  });
  it.each(['domain', 'phone', 'name'] as const)('OSM y Google coincidentes por %s dejan una sola empresa y dos fuentes', async kind => {
    const profile = await prospectingProfile();
    await db.searchProfile.update({ where: { id: profile.id }, data: { sources: ['google-places', 'openstreetmap'] } });
    const candidate: CandidateCompany = { name: kind === 'name' ? 'TALLER COMUN Sociedad Limitada' : 'Otra denominación Google', city: kind === 'name' ? 'ALCANIZ' : 'Caspe', province: 'Teruel', country: 'ES', address: null, website: kind === 'domain' ? 'https://www.taller.example.test' : null, corporatePhone: kind === 'phone' ? '+34 978 000 111' : '978111222', category: '', source: 'google-places', sourceRef: `google-${kind}`, sourceUrl: null, simulated: false };
    const [run] = await runProspecting(profile.id, { db, adapters: { openstreetmap: osmFixture(), 'google-places': { id: 'google-places', search: async () => [candidate] } } });
    expect(run).toMatchObject({ created: 1, duplicates: 1, errors: 0 });
    const rows = await db.company.findMany({ where: { discoveryRunId: run.id }, include: { sourceIdentities: true } });
    expect(rows).toHaveLength(1); expect(rows[0].sourceIdentities).toHaveLength(2); expect(rows[0].name).toBe('Taller Común S.L.');
  });
  it('OSM confirma una pendiente Google anterior usando la comparación en vivo, sin cachear Google', async () => {
    const { profile, company, candidate } = await googlePendingFixture();
    expect(company.acceptanceStatus).toBe('PENDING'); expect(company.researchQueuedAt).toBeNull();
    await db.searchProfile.update({ where: { id: profile.id }, data: { sources: ['openstreetmap'] } });
    const details = vi.fn(async () => ({ ...candidate, website: 'https://taller.example.test' }));
    const [run] = await runProspecting(profile.id, { db, adapters: { openstreetmap: osmFixture() }, googleDetails: details });
    expect(run).toMatchObject({ created: 0, duplicates: 1, errors: 0 }); expect(details).toHaveBeenCalled();
    const row = await db.company.findUniqueOrThrow({ where: { id: company.id }, include: { sourceIdentities: true } });
    expect(row).toMatchObject({ acceptanceStatus: 'PENDING', name: 'Taller Común S.L.', website: 'https://taller.example.test/' });
    expect(row.sourceIdentities).toHaveLength(2); expect(JSON.stringify(row)).not.toContain('Nombre Google no almacenable');
  });
  it('aceptar Google sólo guarda los campos revisados y su procedencia web propia/manual', async () => {
    const { company, candidate } = await googlePendingFixture();
    const date = new Date().toISOString();
    const prepared = await prepareAcceptance(db, company.id, { details: async () => candidate, crawl: async () => ({ sources: [{ id: 'web-1', url: 'https://web-propia.example.test/', date, text: 'Datos públicos propios' }], note: 'Web propia', business: [{ url: 'https://web-propia.example.test/', date, name: 'Nombre de la web', city: 'Alcañiz', phone: '978000111', email: 'info@web-propia.example.test' }] }) });
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).website).toBeNull();
    expect(prepared.proposal.fields.name?.value).toBe('Nombre de la web'); expect(prepared.proposal.fields.phone?.value).not.toBe(candidate.corporatePhone);
    const user = await db.user.findUniqueOrThrow({ where: { email: 'comercial@try.company' } });
    await acceptCompany(db, company.id, { name: 'Nombre revisado manualmente', city: 'Alcañiz', website: 'https://web-propia.example.test/', phone: '978000111', email: 'info@web-propia.example.test', confirmed: true }, user.id, prepared.proposal);
    const row = await db.company.findUniqueOrThrow({ where: { id: company.id }, include: { evidence: true } });
    expect(row).toMatchObject({ acceptanceStatus: 'ACCEPTED', source: 'WEB', name: 'Nombre revisado manualmente', phone: '978000111' });
    expect(row.researchQueuedAt).not.toBeNull(); expect(row.evidence[0].kind).toBe('WEB_OWN');
    const evidence = row.evidence[0].data as { provenance: Record<string, { kind: string; url?: string }> };
    expect(evidence.provenance.name.kind).toBe('confirmado manualmente'); expect(evidence.provenance.phone).toMatchObject({ kind: 'web propia', url: 'https://web-propia.example.test/' });
    expect(await db.task.count({ where: { companyId: company.id } })).toBe(0);
    await acceptCompany(db, company.id, { name: 'No sobrescribir', city: 'Caspe', website: '', phone: '', email: '', confirmed: true }, user.id);
    expect((await db.company.findUniqueOrThrow({ where: { id: company.id } })).name).toBe('Nombre revisado manualmente');
  });
  it('reconcilia un placeholder Google con una empresa OSM ya existente sin duplicarlas', async () => {
    const { profile, company, candidate, adapter } = await googlePendingFixture();
    const independent = await db.company.create({ data: { name: 'Empresa conocida por OSM', normalizedName: randomUUID(), country: 'ES', city: 'Alcañiz', website: candidate.website, normalizedDomain: 'web-propia.example.test', sourceIdentities: { create: { source: 'openstreetmap', sourceRef: 'way/reconcile', attribution: osmAttribution } } } });
    companyIds.push(independent.id);
    const [run] = await runProspecting(profile.id, { db, adapter });
    expect(run).toMatchObject({ created: 0, duplicates: 1, errors: 0 });
    expect(await db.company.findUnique({ where: { id: company.id } })).toBeNull();
    expect(await db.companySource.count({ where: { companyId: independent.id } })).toBe(2);
    expect((await db.company.findUniqueOrThrow({ where: { id: independent.id } })).name).toBe('Empresa conocida por OSM');
  });
  it('las pendientes no entran en investigación y descartar no crea exclusión', async () => {
    const { company } = await googlePendingFixture();
    await expect(investigateCompany(db, company.id)).rejects.toThrow('Acepta la empresa');
    const investigate = vi.fn().mockResolvedValue(undefined);
    await runResearchBatch(db, { investigate, pause: vi.fn().mockResolvedValue(undefined) });
    expect(investigate.mock.calls.some(call => call[1] === company.id)).toBe(false);
    const count = await db.suppressionList.count(); const user = await db.user.findUniqueOrThrow({ where: { email: 'comercial@try.company' } });
    await discardCompany(db, company.id, user.id);
    expect(await db.company.findUniqueOrThrow({ where: { id: company.id } })).toMatchObject({ acceptanceStatus: 'DISCARDED', pipelineStage: 'LOST', researchQueuedAt: null });
    expect(await db.suppressionList.count()).toBe(count); expect(await isSuppressed(db, company.id)).toBe(false);
  });
  it('la puerta de Overpass coordina dos clientes de base sin solapar y con pausa real', async () => {
    await db.sourceThrottle.deleteMany(); const starts: number[] = []; const ends: number[] = []; let active = 0; let maximum = 0;
    const request = async () => { starts.push(Date.now()); active++; maximum = Math.max(maximum, active); await Promise.resolve(); active--; ends.push(Date.now()); };
    await Promise.all([new DatabaseOverpassGate(db).run(request), new DatabaseOverpassGate(db).run(request)]);
    // The pause is measured with PostgreSQL's clock (clock_timestamp); allow a small skew against the JS clock.
    expect(maximum).toBe(1); expect(starts[1] - ends[0]).toBeGreaterThanOrEqual(1900);
  }, 15_000);
  it('el mock crea N Detectadas sin tareas, las encola y la segunda ejecución crea cero', async () => {
    const profile = await prospectingProfile();
    const [first] = await runProspecting(profile.id, { db });
    expect(first).toMatchObject({ source: 'mock', created: 3, errors: 0, duplicates: 0, status: 'SUCCESS' });
    const companies = await db.company.findMany({ where: { discoveryRunId: first.id }, include: { tasks: true, contacts: true } });
    expect(companies).toHaveLength(3);
    for (const company of companies) {
      expect(company.name).toContain('[SIMULADA]'); expect(company.fictional).toBe(true);
      expect(company.pipelineStage).toBe('DETECTED'); expect(company.priority).toBeNull();
      expect(company.detectedAt).not.toBeNull(); expect(company.researchQueuedAt).toBeNull(); expect(company.acceptanceStatus).toBe('PENDING'); expect(company.tasks).toHaveLength(0);
      expect(company.contacts[0]).toMatchObject({ fullName: 'Contacto general', legalBasis: 'LEGITIMATE_INTEREST', email: null, verified: false });
    }
    const [second] = await runProspecting(profile.id, { db });
    expect(second).toMatchObject({ created: 0, duplicates: 3, errors: 0 });
    expect(await db.company.count({ where: { discoveryRunId: first.id } })).toBe(3);
  });
  it('una empresa excluida y borrada no se recrea al volver a rastrear', async () => {
    const profile = await prospectingProfile(1);
    const [first] = await runProspecting(profile.id, { db });
    const company = await db.company.findFirstOrThrow({ where: { discoveryRunId: first.id } });
    await db.suppressionList.create({ data: { companyId: company.id, reason: 'prospecting-test' } });
    await db.company.delete({ where: { id: company.id } });
    expect(await db.suppressionList.findFirst({ where: { reason: 'prospecting-test', companyId: null, companyName: company.name } })).not.toBeNull();
    const [second] = await runProspecting(profile.id, { db });
    expect(second).toMatchObject({ created: 0, suppressed: 1, errors: 0 });
  });
  it.each(['domain', 'phone'] as const)('una exclusión por %s impide crear una empresa nueva', async identifier => {
    const profile = await prospectingProfile(1);
    const [candidate] = await sourceAdapter('mock').search(profile);
    candidate.corporatePhone = '976632132';
    await db.suppressionList.create({ data: { reason: 'prospecting-test', ...(identifier === 'domain' ? { domain: new URL(candidate.website!).hostname } : { phone: '+34 976 632 132' }) } });
    const adapter: SourceAdapter = { id: 'mock', search: async () => [candidate] };
    const [run] = await runProspecting(profile.id, { db, adapter });
    expect(run).toMatchObject({ created: 0, suppressed: 1, errors: 0 });
  });
  it('La Calandina ya sembrada se registra como duplicada sin crear empresa', async () => {
    const profile = await prospectingProfile(1);
    const [candidate] = await sourceAdapter('mock').search(profile);
    Object.assign(candidate, { name: 'LA CALANDINA Sociedad Cooperativa', city: 'Calanda', website: null, corporatePhone: '978123456' });
    const before = await db.company.count();
    const [run] = await runProspecting(profile.id, { db, adapter: { id: 'mock', search: async () => [candidate] } });
    expect(run).toMatchObject({ created: 0, duplicates: 1, errors: 0 });
    expect(await db.company.count()).toBe(before); expect(JSON.stringify(run.matches)).toContain('NAME_CITY');
  });
  it('Google conserva sólo place_id y metadatos propios, sin cachear nombres, webs o teléfonos', async () => {
    const profile = await prospectingProfile(1);
    const candidate: CandidateCompany = { name: 'Nombre de Google no persistible', city: 'Alcañiz', province: 'Teruel', country: 'ES', address: 'Dirección no persistible', website: 'https://google-result.example.test', corporatePhone: '+34999999999', category: 'store', source: 'google-places', sourceRef: 'place-id-test', sourceUrl: 'https://www.google.com/maps', simulated: false };
    const [run] = await runProspecting(profile.id, { db, adapter: { id: 'google-places', search: async () => [candidate] } });
    expect(run).toMatchObject({ created: 1, errors: 0 });
    const company = await db.company.findFirstOrThrow({ where: { discoveryRunId: run.id }, include: { sourceIdentities: true, contacts: true } });
    expect(company.website).toBeNull(); expect(company.phone).toBeNull(); expect(company.address).toBeNull(); expect(company.contacts[0].phone).toBeNull();
    expect(company.name).not.toBe(candidate.name); expect(company.sourceIdentities[0].sourceRef).toBe('place-id-test');
    const names = await liveCompanyNames([company], { apiKey: 'fake', read: async () => candidate.name });
    const html = renderToStaticMarkup(createElement('h1', null, displayCompanyName(company, names)));
    expect(html).toContain(candidate.name);
    const afterRender = await db.company.findUniqueOrThrow({ where: { id: company.id } });
    expect(afterRender.name).toBe(company.name);
    expect(afterRender.name).toMatch(/^Empresa detectada ·/);
    expect(JSON.stringify(afterRender)).not.toContain(candidate.name);

    expect(JSON.stringify(run)).not.toContain(candidate.name); expect(JSON.stringify(run)).not.toContain(candidate.website!);
  });
  it('el máximo cuenta solo nuevas verificadas y guarda rechazos Google sin contenido', async () => {
    const profile = await prospectingProfile(1);
    const candidates: CandidateCompany[] = ['cerrada', 'sin-web', 'confirmada', 'sobrante'].map((kind, index) => ({ name: `Dato privado Google ${kind}`, city: 'Alcañiz', province: 'Teruel', country: 'ES', website: kind === 'sin-web' ? null : `https://${kind}.invalid`, corporatePhone: `97871000${index}`, address: 'Dirección privada Google', category: '', source: 'google-places', sourceRef: `quota-${kind}`, sourceUrl: null, simulated: false, businessStatus: kind === 'cerrada' ? 'CLOSED_TEMPORARILY' : 'OPERATIONAL' }));
    const [run] = await runProspecting(profile.id, { db, adapter: { id: 'google-places', search: async () => candidates } });
    expect(run).toMatchObject({ candidates: 3, created: 2, errors: 0 });
    const rows = await db.company.findMany({ where: { discoveryRunId: run.id } });
    expect(rows.filter(row => row.verificationStatus === 'VERIFIED')).toHaveLength(1);
    expect(rows.filter(row => row.verificationStatus === 'DOUBTFUL')).toHaveLength(1);
    expect(JSON.stringify({ run, rows })).not.toMatch(/Dato privado|Dirección privada|97871000|CLOSED_TEMPORARILY|https:\/\/confirmada/);
    const result = await rescueRejected(db, run.id, 0);
    expect(result.outcome).toBe('CREATED');
    const rescued = await db.company.findUniqueOrThrow({ where: { id: result.companyId } });
    expect(rescued).toMatchObject({ verificationStatus: 'DOUBTFUL', acceptanceStatus: 'PENDING', verificationReasons: ['RESCATE_MANUAL'], website: null, phone: null });
    expect((await rescueRejected(db, run.id, 0).catch(() => null))).toBeNull();
  });
  it('acota evaluación a 5 × N cuando solo hay dudosas', async () => {
    const profile = await prospectingProfile(1);
    const candidates: CandidateCompany[] = Array.from({ length: 10 }, (_, index) => ({ name: `Empresa dudosa ${index}`, city: 'Alcañiz', province: 'Teruel', country: 'ES', website: null, corporatePhone: `97872000${index}`, address: null, category: '', source: 'google-places', sourceRef: `limit-${index}`, sourceUrl: null, simulated: false }));
    const [run] = await runProspecting(profile.id, { db, adapter: { id: 'google-places', search: async () => candidates } });
    expect(run.candidates).toBe(5); expect(run.created).toBe(5);
    expect(await db.company.count({ where: { discoveryRunId: run.id, verificationStatus: 'VERIFIED' } })).toBe(0);
  });
  it('el presupuesto global detiene fuentes que ignoran la señal', async () => {
    const profile = await prospectingProfile(1);
    const [run] = await runProspecting(profile.id, { db, runBudgetMs: 5, adapter: { id: 'google-places', search: () => new Promise(() => {}) } });
    expect(run.candidates).toBe(0); expect(run.created).toBe(0); expect(run.errors).toBeGreaterThan(0);
  });
  it('un perfil inactivo no ejecuta adaptadores', async () => {
    const profile = await prospectingProfile(1); await db.searchProfile.update({ where: { id: profile.id }, data: { active: false } });
    const search = vi.fn(); expect(await runProspecting(profile.id, { db, adapter: { id: 'mock', search } })).toEqual([]); expect(search).not.toHaveBeenCalled();
  });

  it('las empresas suprimidas con y sin guion no reciben tareas tras el seed', async () => {
    const companies = await db.company.findMany({ where: { sourceId: { in: ['la-calandina-s-coop', 'jamcal-alimentacion-sa'] } } });
    expect(companies).toHaveLength(2);
    const ids = companies.map(company => company.id);
    for (const company of companies) {
      expect(await db.task.count({ where: { companyId: company.id } })).toBeGreaterThan(0);
      await db.suppressionList.create({ data: { companyId: company.id, reason: 'Test de generación' } });
    }
    await db.task.deleteMany({ where: { companyId: { in: ids } } });
    await seed();
    for (const id of ids) expect(await db.task.count({ where: { companyId: id } })).toBe(0);
  }, 60_000);
});
