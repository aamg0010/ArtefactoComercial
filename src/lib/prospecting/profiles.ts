import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { sourceNames } from '../sources/types';

const list = (label: string) => z.array(z.string().trim().min(1).max(160, `${label}: cada elemento puede tener como máximo 160 caracteres`)).max(100, `${label}: como máximo 100 elementos`);
// CNAE/CIIU: se aceptan «41.21», «41 21» o «4121»; se guarda solo con dígitos.
const cnae = z.string().trim().transform(value => value.replace(/[.\s-]/g, '')).pipe(z.string().regex(/^\d{2,4}$/, 'Códigos CNAE / CIIU: usa de 2 a 4 dígitos (p. ej. 1102 o 41.21)'));
export const profileSchema = z.object({
  name: z.string().trim().min(2, 'Nombre del perfil: escribe al menos 2 caracteres').max(150, 'Nombre del perfil: como máximo 150 caracteres'),
  active: z.boolean(), country: z.enum(['ES', 'CO'], { errorMap: () => ({ message: 'País: elige España o Colombia' }) }),
  provinces: list('Provincias').min(1, 'Provincias: indica al menos una'), comarcas: list('Comarcas'),
  municipalities: list('Municipios').min(1, 'Municipios: indica al menos uno'), keywords: list('Sector / palabras clave').min(1, 'Sector / palabras clave: indica al menos una'),
  cnaeCodes: z.array(cnae).max(30, 'Códigos CNAE / CIIU: como máximo 30'), productLine: z.string().min(1, 'Línea de producto: elige una'),
  source: z.enum(sourceNames, { errorMap: () => ({ message: 'Fuentes: marca al menos una' }) }),
  maxResults: z.number({ invalid_type_error: 'Máximo de resultados: escribe un número' }).int('Máximo de resultados: escribe un número entero').min(1, 'Máximo de resultados: al menos 1').max(200, 'Máximo de resultados: como máximo 200'),
  sources: z.array(z.enum(sourceNames)).min(1, 'Fuentes: marca al menos una').max(8),
});
export type ProfileDraft = { name?: string; country?: string; provinces?: string[]; comarcas?: string[]; municipalities?: string[]; keywords?: string[]; cnaeCodes?: string[]; productLine?: string; sources?: string[]; maxResults?: number; active?: boolean };

/** Explica al usuario por qué no se pudo guardar o borrar un perfil (sin detalles internos). */
export function profileErrorMessage(error: unknown): string {
  if (error instanceof z.ZodError) return [...new Set(error.issues.map(issue => issue.message))].slice(0, 4).join(' · ');
  const message = error instanceof Error ? error.message : '';
  if (message === 'Falta CSV') return 'Has marcado la fuente csv: pega el CSV en su casilla o desmarca esa fuente.';
  if (message === 'PRODUCT_INACTIVE') return 'Línea de producto: no está activa en el catálogo; elige otra.';
  if (message === 'DELETE_NOT_CONFIRMED') return 'Marca la casilla de confirmación para eliminar el perfil.';
  if (message === 'PROFILE_RUNNING') return 'El perfil se está ejecutando ahora mismo: espera a que termine para eliminarlo.';
  if (message === 'Falta perfil') return 'No se encontró el perfil; recarga la página.';
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return 'El perfil ya no existe; recarga la página.';
  return '';
}export const exampleProfiles = [
  { id: 'seed-profile-food', name: 'Agroalimentaria Bajo Aragón', active: false, country: 'ES' as const,
    provinces: ['Teruel', 'Zaragoza'], comarcas: ['Bajo Aragón', 'Bajo Aragón-Caspe', 'Matarraña', 'Bajo Martín', 'Andorra-Sierra de Arcos'],
    municipalities: ['Alcañiz', 'Calanda', 'Caspe', 'Valderrobres', 'Alcorisa', 'Andorra', 'La Puebla de Híjar'],
    keywords: ['almazara', 'cooperativa agrícola', 'fruta', 'secadero de jamón', 'bodega'], cnaeCodes: [], productLine: 'Athenea', source: 'google-places', sources: ['openstreetmap', 'google-places'], maxResults: 10 },
  { id: 'seed-profile-livestock', name: 'Ganadería Teruel y Zaragoza', active: false, country: 'ES' as const,
    provinces: ['Teruel', 'Zaragoza'], comarcas: ['Bajo Aragón', 'Bajo Aragón-Caspe'], municipalities: ['Alcañiz', 'Calanda', 'Caspe'],
    keywords: ['granja porcina', 'cooperativa ganadera', 'ovino'], cnaeCodes: [], productLine: 'Ganadex', source: 'google-places', sources: ['openstreetmap', 'google-places'], maxResults: 10 },
  { id: 'seed-profile-services', name: 'Pymes de servicios Alcañiz', active: false, country: 'ES' as const,
    provinces: ['Teruel'], comarcas: ['Bajo Aragón'], municipalities: ['Alcañiz'], keywords: ['gestoría', 'distribución', 'taller', 'limpieza'],
    cnaeCodes: [], productLine: 'Soporte técnico', source: 'google-places', sources: ['openstreetmap', 'google-places'], maxResults: 10 },
];
