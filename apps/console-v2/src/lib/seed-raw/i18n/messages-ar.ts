// Every Arabic message. Areas load in parallel so the catalog does not become one monolithic chunk.
export { ar as base } from './ar';
export const areas = import.meta.glob<Record<string, unknown>>('./areas/ar/*.ts', {
  import: 'default',
});
