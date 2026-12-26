// Every Arabic message. The first render waits for the whole language, so it is one download.
export { ar as base } from './ar';
export const areas = import.meta.glob<Record<string, unknown>>('./areas/ar/*.ts', {
  eager: true,
  import: 'default',
});
