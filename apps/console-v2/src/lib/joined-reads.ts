import * as api from './api';

// The list read takes several values for one filter key, so reading related rows for a page of
// records needs one request, not one per record. Only record ids are joined: text keys such as
// `query`, and tokens such as `$current_user`, mean something else to the server.
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDS_PER_READ = 100;
const JOINED_PAGE_SIZE = 1000;
type ListFilter = Record<string, unknown>;
type FilterListOpts = Omit<api.ListOpts, 'filter'>;

function chunksOf<V>(values: V[], size: number): V[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
    values.slice(i * size, (i + 1) * size),
  );
}

export async function readRowsByIds<T>(resource: string, ids: string[]): Promise<T[]> {
  const readEach = (some: string[]) => Promise.all(some.map((id) => api.ui_get_resource_v1<T>(resource, id)));
  const found =
    ids.length > 1 && ids.every((id) => RECORD_ID.test(id))
      ? (
          await Promise.all(
            chunksOf(ids, IDS_PER_READ).map(async (some) => {
              // One more than asked for, so a full answer is never mistaken for a cut one.
              const list = await api.ui_list_resource_v1<T>(resource, {
                filter: { id: some },
                page_size: some.length + 1,
              });
              if (list.total > list.rows.length) return readEach(some);
              const byId = new Map(
                list.rows.map((row) => [String((row as ListFilter).id).toLowerCase(), row]),
              );
              return some.map((id) => byId.get(id.toLowerCase()) ?? null);
            }),
          )
        ).flat()
      : await readEach(ids);
  return found.filter((row) => row != null) as T[];
}

/** Rows for several values of `key`, in the order of `values`. */
async function readJoinedFilter<T>(
  resource: string,
  base: ListFilter,
  key: string,
  values: string[],
  opts: FilterListOpts | undefined,
): Promise<T[]> {
  if (values.length === 1) {
    return (
      await api.ui_list_resource_complete<T>(resource, { ...opts, filter: { ...base, [key]: values[0] } })
    ).rows;
  }
  const list = await api.ui_list_resource_v1<T>(resource, {
    ...opts,
    page_size: JOINED_PAGE_SIZE,
    filter: { ...base, [key]: values },
  });
  if (list.total > list.rows.length) {
    // More rows than one page: read fewer records at a time. Paging a joined read instead could
    // drop rows, because the sort key alone does not fix the order of equal rows.
    const parts = Math.min(
      values.length,
      Math.max(2, Math.ceil((2 * list.total) / Math.max(1, list.rows.length))),
    );
    const smaller = chunksOf(values, Math.ceil(values.length / parts));
    return (
      await Promise.all(smaller.map((some) => readJoinedFilter<T>(resource, base, key, some, opts)))
    ).flat();
  }
  const place = new Map(values.map((value, index) => [value.toLowerCase(), index]));
  const placeOf = (row: T) => place.get(String((row as ListFilter)[key]).toLowerCase()) ?? values.length;
  return [...list.rows].sort((a, b) => placeOf(a) - placeOf(b));
}

export async function readRowsByFilters<T>(
  resource: string,
  filters: ListFilter[],
  opts: FilterListOpts | undefined,
): Promise<T[][]> {
  // Filters that differ only in one record id are read together.
  const joined = new Map<string, { base: ListFilter; key: string; values: Set<string> }>();
  const reads: Array<() => Promise<T[]>> = [];
  const valuesByKey = new Map<string, Set<unknown>>();
  for (const key of new Set(filters.flatMap(Object.keys))) {
    valuesByKey.set(key, new Set(filters.map((filter) => filter[key])));
  }
  const joins = ([key, value]: [string, unknown]) =>
    typeof value === 'string' && RECORD_ID.test(value) && valuesByKey.get(key)!.size > 1;
  for (const filter of filters) {
    const key = opts?.page == null ? Object.entries(filter).find(joins)?.[0] : undefined;
    if (!key) {
      reads.push(async () => (await api.ui_list_resource_complete<T>(resource, { ...opts, filter })).rows);
      continue;
    }
    const { [key]: value, ...base } = filter;
    const group = JSON.stringify([key, Object.entries(base).sort(([a], [b]) => a.localeCompare(b))]);
    const entry = joined.get(group);
    if (entry) {
      entry.values.add(value as string);
      continue;
    }
    const values = new Set([value as string]);
    joined.set(group, { base, key, values });
    reads.push(async () =>
      (
        await Promise.all(
          chunksOf([...values], IDS_PER_READ).map((some) =>
            readJoinedFilter<T>(resource, base, key, some, opts),
          ),
        )
      ).flat(),
    );
  }
  return Promise.all(reads.map((read) => read()));
}
