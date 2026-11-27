// Extracts positioned text fragments from a PDF with pdf.js (no OCR, no external service).
export interface Frag { page: number; x: number; y: number; w: number; str: string }

export async function extractFragments(data: Uint8Array): Promise<{ pages: number; frags: Frag[] }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  const frags: Frag[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      for (const it of tc.items as any[]) {
        if (!it.str || !it.str.trim()) continue;
        frags.push({ page: p, x: it.transform[4], y: it.transform[5], w: it.width, str: it.str });
      }
    }
    return { pages: doc.numPages, frags };
  } finally {
    await doc.destroy();
  }
}
