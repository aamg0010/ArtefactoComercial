import { expect, it } from 'vitest';
import { profileErrorMessage, profileSchema } from './profiles';

const valid = { name: 'Construcción Bajo Aragón', active: true, country: 'ES', provinces: ['Teruel'], comarcas: [], municipalities: ['Alcañiz'],
  keywords: ['construcción'], cnaeCodes: [], productLine: 'SaaS a medida', source: 'google-places', sources: ['google-places'], maxResults: 10 };

it('acepta códigos CNAE con punto o espacios y los guarda solo con dígitos', () => {
  expect(profileSchema.parse({ ...valid, cnaeCodes: ['41.21', '49 41', '1102'] }).cnaeCodes).toEqual(['4121', '4941', '1102']);
});
it('admite hasta 100 municipios y explica el límite', () => {
  expect(profileSchema.parse({ ...valid, municipalities: Array.from({ length: 100 }, (_, i) => `Municipio ${i}`) }).municipalities).toHaveLength(100);
  const result = profileSchema.safeParse({ ...valid, municipalities: Array.from({ length: 101 }, (_, i) => `Municipio ${i}`) });
  expect(result.success).toBe(false);
  if (!result.success) expect(profileErrorMessage(result.error)).toContain('Municipios: como máximo 100');
});
it('explica en castellano qué campo falla', () => {
  const result = profileSchema.safeParse({ ...valid, name: 'A', keywords: [], cnaeCodes: ['41.2.1.9'], maxResults: Number.NaN });
  expect(result.success).toBe(false);
  if (!result.success) {
    const message = profileErrorMessage(result.error);
    expect(message).toContain('Nombre del perfil');
    expect(message).toContain('Sector / palabras clave');
  }
  expect(profileErrorMessage(new Error('Falta CSV'))).toContain('fuente csv');
  expect(profileErrorMessage(new Error('PROFILE_RUNNING'))).toContain('ejecutando');
  expect(profileErrorMessage(new Error('otra cosa'))).toBe('');
});
