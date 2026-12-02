import { test, expect } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { e2eDatabaseUrl, e2eEnvironment } from './environment';

test('doble filtro: trabajos, veredictos, rescate y solo verificadas', async ({ page }) => {
  test.setTimeout(60_000);
  const db = new PrismaClient({ datasources: { db: { url: e2eDatabaseUrl } } });
  const id = 'fase19-doble-filtro';
  try {
    await db.searchProfile.create({ data: { id, name: 'Fase19 doble filtro', country: 'ES', provinces: ['Teruel'], municipalities: ['Calanda'], comarcas: [], keywords: ['fase19'], cnaeCodes: [], productLine: 'Athenea', active: true, source: 'mock', sources: ['mock'], maxResults: 2 } });
    await page.goto('/login');
    await page.getByLabel('Email', { exact: true }).fill('admin@try.company');
    await page.getByLabel('Contraseña', { exact: true }).fill(e2eEnvironment.SEED_ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page).toHaveURL('http://localhost:3100/');
    await page.goto('/rastreo');
    const profile = page.getByRole('article', { name: 'Fase19 doble filtro', exact: true });
    await profile.getByRole('button', { name: 'Ejecutar ahora', exact: true }).click();
    await expect(page.getByText('Rastreando y verificando…', { exact: false })).toBeVisible();
    const result = page.getByRole('status', { name: 'Resultado de la búsqueda', exact: true });
    await expect(result).toContainText('Verificadas 1', { timeout: 25_000 });
    await expect(result).toContainText('Dudosas 1');
    await expect(result).toContainText('Descartadas 2');
    await expect(result).toContainText('cierre temporal o permanente');
    await expect(result).toContainText('otra empresa o municipio');
    const detected = page.getByRole('region', { name: 'Detectadas hoy', exact: true });
    await expect(detected.getByRole('region', { name: 'Verificadas', exact: true })).toContainText('Fase19 coincide');
    await detected.getByText('Dudosas (1)', { exact: true }).first().click();
    await expect(detected.getByRole('region', { name: 'Dudosas', exact: true })).toContainText('sin web propia comprobable');
    await detected.getByText('Descartadas en el último rastreo (2)', { exact: true }).click();
    const rejected = detected.getByRole('region', { name: 'Descartadas en el último rastreo', exact: true });
    await rejected.getByRole('button', { name: 'Añadir igualmente', exact: true }).last().click();
    await expect(detected.locator('summary').filter({ hasText: /^Dudosas/ })).toHaveText('Dudosas (2)');
    await page.goto('/?mostrar=all&q=Fase19');
    await expect(page.getByRole('table')).toContainText('Verificada');
    await expect(page.getByRole('table')).toContainText('Dudosa');
    await page.getByLabel('Solo verificadas', { exact: true }).check();
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.getByRole('table')).toContainText('Fase19 coincide');
    await expect(page.getByRole('table')).not.toContainText('Fase19 sin-web');
    const verified = await db.company.findFirstOrThrow({ where: { discoveryRun: { profileId: id }, verificationStatus: 'VERIFIED' } });
    await page.goto(`/empresas/${verified.id}`);
    await page.getByRole('button', { name: 'Verificar datos', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Verificación', exact: true })).toContainText('Verificada', { timeout: 20_000 });
    expect(await db.company.count({ where: { discoveryRun: { profileId: id } } })).toBe(3);
  } finally {
    await db.company.deleteMany({ where: { discoveryRun: { profileId: id } } });
    await db.companySource.deleteMany({ where: { source: 'mock', sourceRef: { startsWith: 'fase19-' } } });
    await db.searchProfile.deleteMany({ where: { id } });
    await db.$disconnect();
  }
});
