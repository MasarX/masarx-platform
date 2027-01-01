import en from "./en.json";
import ar from "./ar.json";

export type Copy = typeof en;
export const messages = (locale: string): Copy => (locale.startsWith("ar") ? ar : en);
