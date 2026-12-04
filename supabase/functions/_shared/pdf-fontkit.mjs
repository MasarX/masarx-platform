import { Readable } from "node:stream";

export function createPdfFontkit(create) {
  return {
    create(bytes, postscriptName) {
      const font = create(bytes, postscriptName);
      const createSubset = font.createSubset.bind(font);
      font.createSubset = () => {
        const subset = createSubset();
        // Encode inside pdf-lib's save promise so encoder errors reject the awaited work.
        return Object.assign(subset, { encodeStream: () => Readable.from([subset.encode()]) });
      };
      return font;
    },
  };
}
