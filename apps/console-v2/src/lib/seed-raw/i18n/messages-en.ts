// Every English message. Areas load in parallel so the catalog does not become one monolithic chunk.
export { en as base } from './en';
export const areas = import.meta.glob<Record<string, unknown>>('./areas/en/*.ts', {
  import: 'default',
});
