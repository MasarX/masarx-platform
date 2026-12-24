// service-offerings-layout.ts: remembers whether this browser shows services as a list or as cards.
export type OfferingsLayout = 'list' | 'cards';

export const OFFERINGS_LAYOUT_KEY = 'mx.catalog.offerings.layout';

export function readLayout(): OfferingsLayout {
  try {
    return window.localStorage.getItem(OFFERINGS_LAYOUT_KEY) === 'cards' ? 'cards' : 'list';
  } catch {
    return 'list';
  }
}

export function writeLayout(layout: OfferingsLayout): void {
  try {
    window.localStorage.setItem(OFFERINGS_LAYOUT_KEY, layout);
  } catch {
    // Storage is blocked: the choice lasts until the page closes.
  }
}
