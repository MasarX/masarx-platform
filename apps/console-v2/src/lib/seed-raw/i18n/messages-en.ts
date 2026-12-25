// Every English message. The first render waits for the whole language, so it is one download.
export { en as base } from './en';
export const areas = import.meta.glob<Record<string, unknown>>('./areas/en/*.ts', {
  eager: true,
  import: 'default',
});
