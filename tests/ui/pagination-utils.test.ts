import { resolvePaginationDisplay, resolvePaginationSettings } from "../../packages/ui/src/pagination-utils";
import {
  loadUiPaginationLimits,
  resolveUiPaginationLimits,
} from "../../packages/ui/src/pagination-defaults";

describe("pagination display counts", () => {
  test.each([
    [1, 0, 4, { total: 4, start: 1, end: 4 }],
    [1, 50, 4, { total: 54, start: 51, end: 54 }],
    [100, 0, 4, { total: 100, start: 1, end: 4 }],
    [0, 0, 4, { total: 4, start: 1, end: 4 }],
    [1, 50, 0, { total: 1, start: 0, end: 0 }],
    [0, 50, 0, { total: 0, start: 0, end: 0 }],
  ])("keeps estimated totals consistent with observed rows (%s, %s, %s)", (total, offset, itemsCount, expected) => {
    expect(resolvePaginationDisplay({ total, totalIsEstimate: true, offset, itemsCount })).toEqual(expected);
  });

  test.each([null, Number.NaN, Number.POSITIVE_INFINITY, -1])("does not invent a total when it is unknown (%s)", (total) => {
    expect(resolvePaginationDisplay({ total, totalIsEstimate: true, offset: 50, itemsCount: 4 }))
      .toEqual({ total: null, start: 51, end: 54 });
  });

  test("exact ranges describe returned rows rather than the requested page size", () => {
    expect(resolvePaginationDisplay({ total: 100, totalIsEstimate: false, offset: 25, itemsCount: 4 }))
      .toEqual({ total: 100, start: 26, end: 29 });
  });
});

test("resolvePaginationSettings returns defaults", () => {
  const settings = resolvePaginationSettings(null);

  expect(settings.maxPageSize).toBe(200);
  expect(settings.allowedSizes).toEqual([10, 25, 50, 100, 200]);
  expect(settings.defaultPageSize).toBe(25);
  expect(settings.clientMaxRows).toBe(200);
  expect(settings.clientAllowedSizes).toEqual([10, 25, 50, 100, 200]);
  expect(settings.clientDefaultPageSize).toBe(25);
});

test("resolvePaginationSettings normalizes client settings", () => {
  const settings = resolvePaginationSettings({
    max_page_size: 50,
    allowed_sizes: [5, 10, 60, "20"],
    default_page_size: 60,
    client_max_rows: 30,
    client_allowed_sizes: [5, 25, 40],
    client_default_page_size: 40,
  });

  expect(settings.maxPageSize).toBe(50);
  expect(settings.allowedSizes).toEqual([5, 10, 20]);
  expect(settings.defaultPageSize).toBe(5);
  expect(settings.clientMaxRows).toBe(30);
  expect(settings.clientAllowedSizes).toEqual([5, 25]);
  expect(settings.clientDefaultPageSize).toBe(5);
});

describe("ui_pagination view page-size resolution", () => {
  const PLATFORM_DEFAULTS = {
    max_page_size: 200,
    default_page_size: 25,
    allowed_sizes: [10, 25, 50, 100, 200],
    list_page_size: 50,
    detail_page_size: 200,
    map_pin_fetch_limit: 500,
    autocomplete_page_size: 25,
  };

  test("applies platform default sizes when no tenant override is present", async () => {
    const settingsPreview = jest.fn().mockResolvedValue({
      category: "ui_pagination",
      scope_type: "global",
      value: PLATFORM_DEFAULTS,
    });

    const limits = await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: "tenant", scopeId: "tenant-default" },
    );

    expect(settingsPreview).toHaveBeenCalledWith({
      category: "ui_pagination",
      scopeType: "tenant",
      scopeId: "tenant-default",
    });
    expect(limits).toEqual({
      listPageSize: 50,
      detailPageSize: 200,
      mapPinFetchLimit: 500,
      autocompletePageSize: 25,
    });
  });

  test("applies tenant override sizes for list, detail, map-pin and autocomplete views", async () => {
    const settingsPreview = jest.fn().mockResolvedValue({
      category: "ui_pagination",
      scope_type: "tenant",
      scope_id: "tenant-override",
      value: {
        max_page_size: 150,
        default_page_size: 30,
        allowed_sizes: [15, 30, 75, 120, 150],
        list_page_size: 75,
        detail_page_size: 120,
        map_pin_fetch_limit: 300,
        autocomplete_page_size: 15,
      },
    });

    const limits = await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: "tenant", scopeId: "tenant-override" },
    );

    expect(limits).toEqual({
      listPageSize: 75,
      detailPageSize: 120,
      mapPinFetchLimit: 300,
      autocompletePageSize: 15,
    });
  });

  test("defensively bounds malformed or out-of-range view sizes", async () => {
    const bounded = resolveUiPaginationLimits({
      max_page_size: 100,
      default_page_size: 20,
      allowed_sizes: [10, 20, 100],
      list_page_size: 999,
      detail_page_size: -5,
      map_pin_fetch_limit: 99999,
      autocomplete_page_size: "invalid",
    });

    expect(bounded).toEqual({
      listPageSize: 100,
      detailPageSize: 100,
      mapPinFetchLimit: 5000,
      autocompletePageSize: 20,
    });

    const whitespaceOnly = resolveUiPaginationLimits({
      max_page_size: 100,
      default_page_size: 20,
      allowed_sizes: [10, 20, 100],
      list_page_size: "   ",
      detail_page_size: "\t",
      map_pin_fetch_limit: " ",
      autocomplete_page_size: "\n",
    });

    expect(whitespaceOnly).toEqual({
      listPageSize: 20,
      detailPageSize: 100,
      mapPinFetchLimit: 100,
      autocompletePageSize: 20,
    });

    const fallback = await loadUiPaginationLimits({
      settingsPreview: jest.fn().mockRejectedValue(new Error("unavailable")),
    });
    expect(fallback).toEqual({
      listPageSize: 25,
      detailPageSize: 200,
      mapPinFetchLimit: 200,
      autocompletePageSize: 25,
    });
  });

  test("normalizes scopeType and scopeId before calling settingsPreview", async () => {
    const settingsPreview = jest.fn().mockResolvedValue({ value: null });

    await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: "  ", scopeId: "  " },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "ui_pagination",
      scopeType: "tenant",
      scopeId: null,
    });

    await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: " PLATFORM ", scopeId: "org-1" },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "ui_pagination",
      scopeType: "global",
      scopeId: null,
    });

    await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: " GLOBAL ", scopeId: "org-1" },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "ui_pagination",
      scopeType: "global",
      scopeId: null,
    });

    await loadUiPaginationLimits(
      { settingsPreview },
      { scopeType: " TENANT ", scopeId: " org-1 " },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "ui_pagination",
      scopeType: "tenant",
      scopeId: "org-1",
    });
  });
});
