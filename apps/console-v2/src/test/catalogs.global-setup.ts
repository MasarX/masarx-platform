import type { TestProject } from 'vitest/node';
import { loadConsoleCatalog, type Locale } from '../lib/i18n-catalog';

declare module 'vitest' {
  interface ProvidedContext {
    consoleCatalogs: Record<Locale, Awaited<ReturnType<typeof loadConsoleCatalog>>>;
  }
}

export default async function setup(project: TestProject) {
  const [en, ar] = await Promise.all([loadConsoleCatalog('en'), loadConsoleCatalog('ar')]);
  project.provide('consoleCatalogs', { en, ar });
}
