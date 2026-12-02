import { expect, test } from '@playwright/test';
import { e2eEnvironment } from './environment';

test('perfil de rastreo: el error explica el campo y conserva lo escrito; CNAE con punto; eliminar con confirmación', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('admin@try.company');
  await page.getByLabel('Contraseña', { exact: true }).fill(e2eEnvironment.SEED_ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL('http://localhost:3100/');
  await page.goto('/rastreo');
  const form = page.getByRole('region', { name: 'Nuevo perfil', exact: true });
  await form.getByLabel('openstreetmap', { exact: true }).uncheck();
  await form.getByLabel('csv', { exact: true }).check();
  await form.getByLabel('Nombre del perfil', { exact: true }).fill('Perfil E2E borrable');
  await form.getByLabel('Provincias', { exact: true }).fill('Teruel');
  await form.getByLabel('Municipios', { exact: true }).fill('Alcañiz; Calanda');
  await form.getByLabel('Sector / palabras clave', { exact: true }).fill('construcción; transporte');
  await form.getByLabel('Códigos CNAE / CIIU (opcional)', { exact: true }).fill('41.21; 4941');
  await form.getByRole('button', { name: 'Crear perfil', exact: true }).click();
  // Fuente csv sin CSV: se explica el motivo y no se pierde lo escrito.
  await expect(page.getByRole('alert').filter({ hasText: 'Has marcado la fuente csv' })).toBeVisible();
  await expect(form.getByLabel('Nombre del perfil', { exact: true })).toHaveValue('Perfil E2E borrable');
  await expect(form.getByLabel('Municipios', { exact: true })).toHaveValue('Alcañiz; Calanda');
  await form.getByLabel('csv', { exact: true }).uncheck();
  await form.getByRole('button', { name: 'Crear perfil', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Perfil guardado.' })).toBeVisible();
  const profile = page.getByRole('article', { name: 'Perfil E2E borrable', exact: true });
  await expect(profile).toBeVisible();
  await profile.getByText('Editar perfil', { exact: true }).click();
  await expect(profile.getByLabel('Códigos CNAE / CIIU (opcional)', { exact: true })).toHaveValue('4121; 4941');
  await profile.locator('summary', { hasText: 'Eliminar perfil' }).click();
  await profile.getByRole('checkbox', { name: /Entiendo que se borra el perfil/ }).check();
  await profile.getByRole('button', { name: 'Eliminar perfil', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Perfil eliminado.' })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Perfil E2E borrable', exact: true })).toHaveCount(0);
});
