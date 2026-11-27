declare module 'bidi-js' {
  const factory: () => {
    getEmbeddingLevels(text: string, dir?: 'ltr' | 'rtl' | 'auto'): { levels: Uint8Array; paragraphs: unknown[] };
    getReorderSegments(text: string, levels: unknown, start?: number, end?: number): [number, number][];
    getMirroredCharactersMap(text: string, levels: unknown, start?: number, end?: number): Map<number, string>;
  };
  export default factory;
}
