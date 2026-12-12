import type { TestProject } from 'vitest/node';
import { loadConsoleCatalog, type Locale } from '../lib/i18n-catalog';

declare module 'vitest' {
  interface ProvidedContext {
    consoleCatalogs: Record<Locale, Awaited<ReturnType<typeof loadConsoleCatalog>>> | null;
  }
}

export default async function setup(project: TestProject) {
  // Global setup lives for the entire watch session. Let Vite reload catalog
  // modules in the workers when a translation changes.
  if (project.config.watch) {
    project.provide('consoleCatalogs', null);
    return;
  }

  const [en, ar] = await Promise.all([loadConsoleCatalog('en'), loadConsoleCatalog('ar')]);
  project.provide('consoleCatalogs', { en, ar });
}
