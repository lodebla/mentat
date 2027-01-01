import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { NotebookImport } from '@mentat/contract';
import { pdf } from '../../../../tests/fixtures/notebook-pdf';
import { NotebookImportError, prepareNotebookImport } from './notebook-import';

const importNotebookDocument = async (input: NotebookImport) => (await prepareNotebookImport(input)).extract();

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngBytes = Buffer.from(PNG, 'base64');

const file = (name: string, content: string | Uint8Array): NotebookImport =>
  ({ kind: 'file', name, contentBase64: Buffer.from(typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString('base64') });

type ZipEntry = { name: string; content: string | Uint8Array; store?: boolean; declaredSize?: number };

function zip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : Buffer.from(entry.content);
    const stored = entry.store === true;
    const body = stored ? data : deflateRawSync(data);
    const name = Buffer.from(entry.name, 'utf8');
    const size = entry.declaredSize ?? data.length;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(stored ? 0 : 8, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(header, name, body);
    centrals.push(central, name);
    offset += header.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
  + ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (items: readonly [string, string, string][]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
    items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${type === 'hyperlink' ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
const drawing = (id: string, alt: string) => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="x" descr="${alt}"/><a:graphic><a:graphicData>`
  + `<pic:pic><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

function docx(body: string, media: readonly ZipEntry[] = [], extra: readonly ZipEntry[] = [], relations: readonly [string, string, string][] = []): Buffer {
  return zip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: '_rels/.rels', content: rels([['rId1', 'officeDocument', 'word/document.xml']]) },
    { name: 'word/document.xml', content: `<?xml version="1.0"?><w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', content: rels(relations) },
    ...media,
    ...extra,
  ]);
}

const placeholders = (text: string) => [...text].filter((char) => char === '\uFFFC').length;

function scan(text: string): Buffer {
  const canvas = createCanvas(960, 160);
  const context = canvas.getContext('2d');
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = 'black';
  context.font = '44px sans-serif';
  context.fillText(text, 32, 90);
  return canvas.toBuffer('image/png');
}

describe('N01: riconoscimento delle immagini importate', () => {
  it('riconosce due immagini, senza spostare i riferimenti UTF-16 né confondere il testo adiacente', async () => {
    const one = scan('La prima valvola misura 24 bar.');
    const two = scan('Il secondo pistone misura 18 cm.');
    const embedded = (data: Buffer) => `![Schema](data:image/png;base64,${data.toString('base64')})`;
    const doc = await importNotebookDocument(file('Schema.md', `Inizio 𝞴\n\n${embedded(one)}\n\nAltro testo.\n\n${embedded(two)}\n\nFine.`));
    const [left, right] = doc.images;
    expect(doc.text).toContain('prima valvola');
    expect(doc.text).toContain('secondo pistone');
    expect(left).toMatchObject({ ocr: 'recognized', offset: doc.text.indexOf('\uFFFC') });
    expect(right).toMatchObject({ ocr: 'recognized', offset: doc.text.lastIndexOf('\uFFFC') });
    expect(doc.text.slice(left!.offset + 1, left!.ocrEnd).trim()).toBe('La prima valvola misura 24 bar.');
    expect(doc.text.slice(right!.offset + 1, right!.ocrEnd).trim()).toBe('Il secondo pistone misura 18 cm.');
    expect(doc.text.slice(left!.ocrEnd, right!.offset).trim()).toBe('Altro testo.');
    expect(doc.text.slice(right!.ocrEnd).trim()).toBe('Fine.');
  });

  it('distingue il riconoscimento spento da una figura senza parole e da dati indecodificabili', async () => {
    const input = file('Manometro.png', scan('Pressione 15 bar'));
    const off = await importNotebookDocument({ ...input, ocr: false });
    expect(off).toMatchObject({ text: '\uFFFC', images: [{ ocr: 'off' }] });
    expect((await importNotebookDocument(file('Bianco.png', scan('')))).images[0]!.ocr).toBe('empty');
    expect((await importNotebookDocument(file('Guasto.png', pngBytes.subarray(0, 9)))).images[0]!.ocr).toBe('failed');
  });
});

describe('importNotebookDocument: pasted text', () => {
  it('keeps the text, strips NUL and stray placeholders, and turns embedded Markdown images into images', async () => {
    const document = await importNotebookDocument({ kind: 'text', title: `  ${'T'.repeat(300)}  `, text: `Uno\u0000 due\uFFFC\r\n![Punto](data:image/png;base64,${PNG}) fine` });
    expect(document.title).toHaveLength(256);
    expect(document.title.endsWith('…')).toBe(true);
    expect(document).toMatchObject({ format: 'text', text: 'Uno due\n\uFFFC fine' });
    expect(document.images).toMatchObject([{ offset: 8, alt: 'Punto', dataUrl: `data:image/png;base64,${PNG}` }]);
  });
});

describe('importNotebookDocument: uploaded files', () => {
  it.each(['BMI e metabolismo', 'La firma di un documento è %PDF-1.7'])('legge come Markdown il testo «%s»', async (text) => {
    expect(await importNotebookDocument(file('lezione.md', text))).toMatchObject({ format: 'markdown', text });
  });

  it('legge il testo Markdown in UTF-16 senza BOM', async () => {
    const text = 'Moto circolare';
    expect(await importNotebookDocument(file('lezione.md', Buffer.from(text, 'utf16le')))).toMatchObject({ format: 'markdown', text });
  });

  it('keeps fenced comments as code and references as plain URLs, without duplicating autolinks', async () => {
    const markdown = '````python\n# Carica\n\nprint("```")\n````\n\nVedi [prova][1] e <https://example.org/>.\n\n[1]: https://example.org/prova';
    const doc = await importNotebookDocument(file('prova.md', markdown));
    expect(doc.text).toBe('````python\n# Carica\n\nprint("```")\n````\n\nVedi prova (https://example.org/prova) e https://example.org/.');
  });

  it('reads Markdown as text, keeping formulas, embedding data images and leaving remote images as text', async () => {
    const markdown = [
      '# Appunti', '', 'Testo *enfatico* con formula $E = mc^2$.', '', '$$', '\\int_0^1 x\\,dx', '$$', '',
      `![Punto](data:image/png;base64,${PNG})`, '', '![Remota](https://example.com/x.png)', '', '- uno', '- due',
    ].join('\n');
    const document = await importNotebookDocument(file('appunti.md', markdown));
    expect(document).toMatchObject({ title: 'appunti', format: 'markdown' });
    expect(document.text).toBe('Appunti\n\nTesto enfatico con formula $E = mc^2$.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n\uFFFC\n\n![Remota](https://example.com/x.png)\n\n• uno\n• due');
    expect(document.images).toHaveLength(1);
    expect(document.text[document.images[0]!.offset]).toBe('\uFFFC');
    expect(document.images[0]).toMatchObject({ alt: 'Punto', dataUrl: `data:image/png;base64,${PNG}` });
  });

  it('imports a raster image as an image-only document', async () => {
    const document = await importNotebookDocument(file('lavagna.png', pngBytes));
    expect(document).toMatchObject({ title: 'lavagna', format: 'image', text: '\uFFFC', images: [{ offset: 0, alt: 'lavagna.png', dataUrl: `data:image/png;base64,${PNG}` }] });
  });

  it('cleans HTML: no scripts or navigation, lists, MathML as TeX, embedded images', async () => {
    const html = '<!doctype html><html><head><title>Prova</title><script>alert(1)</script></head><body><nav>Menu</nav><main><h1>Titolo</h1>'
      + '<p>Testo   con <b>grassetto</b>.</p><ul><li>uno</li><li>due</li></ul><p>Formula <math><semantics><mi>x</mi>'
      + `<annotation encoding="application/x-tex">x^2</annotation></semantics></math></p><p><img src="data:image/png;base64,${PNG}" alt="Punto">`
      + '<img src="https://example.com/a.png" alt="Remota"></p></main><footer>Piede</footer></body></html>';
    const document = await importNotebookDocument(file('pagina.html', html));
    expect(document.format).toBe('html');
    expect(document.text).toBe('Titolo\n\nTesto con grassetto.\n\n• uno\n• due\n\nFormula $x^2$\n\n\uFFFC[Immagine: Remota]');
    expect(document.images).toMatchObject([{ offset: document.text.indexOf('\uFFFC'), alt: 'Punto' }]);
  });

  it('recovers the accessible formula in a MediaWiki fallback, not arbitrary hidden content', async () => {
    const html = '<p>Energia <span class="mwe-math-element"><span style="display: none;"><math><semantics><annotation encoding="application/x-tex">E=mc^2</annotation></semantics></math></span>'
      + '<img alt="E=mc^2" aria-hidden="true"></span><span style="display: none;">invisibile</span></p>';
    expect((await importNotebookDocument(file('energia.html', html))).text).toBe('Energia $E=mc^2$');
  });

  it('preserves Word fractions, roots, exponents, subscripts and the address of a citation', async () => {
    const math = '<m:oMath><m:f><m:num><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:num>'
      + '<m:den><m:rad><m:deg/><m:e><m:sSub><m:e><m:r><m:t>y</m:t></m:r></m:e><m:sub><m:r><m:t>i</m:t></m:r></m:sub></m:sSub></m:e></m:rad></m:den></m:f></m:oMath>';
    const bytes = docx(`<w:p>${math}</w:p><w:p><w:hyperlink r:id="cite"><w:r><w:t>Prova</w:t></w:r></w:hyperlink></w:p>`, [], [], [['cite', 'hyperlink', 'https://example.org/prova']]);
    expect((await importNotebookDocument(file('formule.docx', bytes))).text).toBe('$\\frac{x^{2}}{\\sqrt{y_{i}}}$\n\nProva (https://example.org/prova)');
  });

  it('reads DOCX paragraphs, lists, tables, images and footnotes', async () => {
    const body = '<w:p><w:r><w:t>Titolo</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t xml:space="preserve">Primo </w:t></w:r><w:r><w:t>paragrafo</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>'
      + '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Voce</w:t></w:r></w:p>'
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
      + drawing('rIdImg', 'Un grafico');
    const footnotes = `<?xml version="1.0"?><w:footnotes ${W}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>`
      + '<w:footnote w:id="1"><w:p><w:r><w:t>Testo della nota</w:t></w:r></w:p></w:footnote></w:footnotes>';
    const bytes = docx(body, [{ name: 'word/media/a.png', content: pngBytes }], [{ name: 'word/footnotes.xml', content: footnotes }],
      [['rIdImg', 'image', 'media/a.png'], ['rIdNotes', 'footnotes', 'footnotes.xml']]);
    const document = await importNotebookDocument(file('relazione.docx', bytes));
    expect(document.format).toBe('docx');
    expect(document.text).toBe('Titolo\n\nPrimo paragrafo[1]\n• Voce\n\nA\tB\n\n\uFFFC\n\nNote\n\n[1] Testo della nota');
    expect(document.images).toMatchObject([{ offset: document.text.indexOf('\uFFFC'), alt: 'Un grafico', dataUrl: `data:image/png;base64,${PNG}` }]);
  });

  it('reads ODT headings, spaces, lists, pictures and notes', async () => {
    const content = '<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
      + ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"'
      + ' xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:body><office:text>'
      + '<text:h text:outline-level="1">Capitolo</text:h><text:p>Uno<text:s text:c="2"/>due<text:tab/>tre<text:note text:note-class="footnote">'
      + '<text:note-citation>1</text:note-citation><text:note-body><text:p>Nota ODT</text:p></text:note-body></text:note></text:p>'
      + '<text:list><text:list-item><text:p>Elemento</text:p></text:list-item></text:list>'
      + '<text:p><draw:frame><draw:image xlink:href="Pictures/a.png"/><svg:title>Logo</svg:title></draw:frame></text:p>'
      + '</office:text></office:body></office:document-content>';
    const bytes = zip([
      { name: 'mimetype', content: 'application/vnd.oasis.opendocument.text', store: true },
      { name: 'content.xml', content },
      { name: 'Pictures/a.png', content: pngBytes },
    ]);
    const document = await importNotebookDocument(file('tesi.odt', bytes));
    expect(document.format).toBe('odt');
    expect(document.text).toBe('Capitolo\n\nUno  due\ttre[1]\n• Elemento\n\n\uFFFC\n\nNote\n\n[1] Nota ODT');
    expect(document.images).toMatchObject([{ alt: 'Logo' }]);
  });

  it('reads EPUB chapters in spine order with their images', async () => {
    const bytes = zip([
      { name: 'mimetype', content: 'application/epub+zip', store: true },
      { name: 'META-INF/container.xml', content: '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>' },
      {
        name: 'OEBPS/content.opf',
        content: '<?xml version="1.0"?><package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Libro</dc:title></metadata><manifest>'
          + '<item id="c2" href="testo/c2.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="testo/c1.xhtml" media-type="application/xhtml+xml"/>'
          + '</manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
      },
      { name: 'OEBPS/testo/c1.xhtml', content: '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Capitolo uno</h1><p>Testo <img src="../img/a.png" alt="Figura"/></p></body></html>' },
      { name: 'OEBPS/testo/c2.xhtml', content: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Fine.</p></body></html>' },
      { name: 'OEBPS/img/a.png', content: pngBytes },
    ]);
    const document = await importNotebookDocument(file('libro.epub', bytes));
    expect(document).toMatchObject({ format: 'epub', text: 'Capitolo uno\n\nTesto \uFFFC\n\nFine.', images: [{ offset: 20, alt: 'Figura' }] });
  });

  it('reads XLSX sheets as tab-separated rows', async () => {
    const bytes = zip([
      { name: '_rels/.rels', content: rels([['rId1', 'officeDocument', 'xl/workbook.xml']]) },
      { name: 'xl/workbook.xml', content: `<workbook xmlns:r="${REL}"><sheets><sheet name="Dati" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      { name: 'xl/_rels/workbook.xml.rels', content: rels([['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'sharedStrings', 'sharedStrings.xml']]) },
      { name: 'xl/sharedStrings.xml', content: '<sst><si><t>Nome</t></si><si><r><t>Et</t></r><r><t>à</t></r></si></sst>' },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
          + '<row r="2"><c r="A2" t="inlineStr"><is><t>Ada</t></is></c><c r="C2"><v>36</v></c></row></sheetData></worksheet>',
      },
    ]);
    const document = await importNotebookDocument(file('dati.xlsx', bytes));
    expect(document).toMatchObject({ format: 'xlsx', text: 'Foglio: Dati\n\nNome\tEtà\nAda\t\t36', images: [] });
  });

  it('reads PPTX slides with their text and pictures', async () => {
    const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"`;
    const bytes = zip([
      { name: '_rels/.rels', content: rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]) },
      { name: 'ppt/presentation.xml', content: `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId7"/></p:sldIdLst></p:presentation>` },
      { name: 'ppt/_rels/presentation.xml.rels', content: rels([['rId7', 'slide', 'slides/slide1.xml']]) },
      {
        name: 'ppt/slides/slide1.xml',
        content: `<p:sld ${P}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Titolo slide</a:t></a:r></a:p><a:p><a:r><a:t>Punto</a:t></a:r></a:p></p:txBody></p:sp>`
          + '<p:pic><p:nvPicPr><p:cNvPr id="3" name="img" descr="Schema"/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>',
      },
      { name: 'ppt/slides/_rels/slide1.xml.rels', content: rels([['rId2', 'image', '../media/a.png']]) },
      { name: 'ppt/media/a.png', content: pngBytes },
    ]);
    const document = await importNotebookDocument(file('lezione.pptx', bytes));
    expect(document).toMatchObject({ format: 'pptx', text: 'Diapositiva 1\n\nTitolo slide\nPunto\n\n\uFFFC', images: [{ alt: 'Schema' }] });
  });

  it('reads PDF text and adds a page facsimile for a page that paints an image', async () => {
    const document = await importNotebookDocument(file('scansione.pdf', pdf()));
    expect(document.format).toBe('pdf');
    expect(document.text).toContain('Ciao dal PDF');
    expect(placeholders(document.text)).toBe(1);
    expect(document.images).toHaveLength(1);
    expect(document.images[0]!.alt).toBe('Pagina 2');
    expect(document.text[document.images[0]!.offset]).toBe('\uFFFC');
    expect(document.images[0]!.dataUrl).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  });

  it('reads RTF text with code-page and Unicode characters', async () => {
    const rtf = '{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}\\f0 Citt\\\'e0 \\u8364? euro\\par Seconda riga}';
    expect(await importNotebookDocument(file('lettera.rtf', rtf))).toMatchObject({ format: 'rtf', text: 'Città € euro\nSeconda riga' });
  });

  it('reads Jupyter notebooks without running them', async () => {
    const notebook = {
      cells: [
        { cell_type: 'markdown', source: ['# Titolo\n', '$x$'] },
        { cell_type: 'code', source: 'print(1)', outputs: [{ output_type: 'stream', text: ['1\n'] }, { output_type: 'display_data', data: { 'image/png': PNG } }] },
      ],
    };
    const document = await importNotebookDocument(file('analisi.ipynb', JSON.stringify(notebook)));
    expect(document).toMatchObject({ format: 'ipynb', text: 'Titolo\n\n$x$\n\n```\nprint(1)\n```\n\n1\n\n\uFFFC', images: [{ alt: 'Risultato della cella' }] });
  });

  it('tells the reader when the text is cut at two million characters', async () => {
    const document = await importNotebookDocument(file('lungo.txt', 'a'.repeat(2_100_000)));
    expect(document.text.length).toBeLessThanOrEqual(2_000_000);
    expect(document.text).toContain('Il testo supera 2.000.000 caratteri');
  });

  it('omits images past 20 MiB of data URLs and says so', async () => {
    const blob = () => Buffer.concat([pngBytes.subarray(0, 8), randomBytes(8 * 1024 * 1024)]);
    const bytes = docx(drawing('rId1', 'Prima') + drawing('rId2', 'Seconda'), [
      { name: 'word/media/1.png', content: blob(), store: true },
      { name: 'word/media/2.png', content: blob(), store: true },
    ], [], [['rId1', 'image', 'media/1.png'], ['rId2', 'image', 'media/2.png']]);
    const document = await importNotebookDocument(file('foto.docx', bytes));
    expect(document.images.map((image) => image.alt)).toEqual(['Prima']);
    expect(document.text).toContain('[Immagine omessa — Seconda]');
    expect(document.text).toContain('le immagini superano il limite di 20 MiB per documento');
  });
});

describe('importNotebookDocument: refusals', () => {
  const refusal = async (input: NotebookImport) => {
    const error = await importNotebookDocument(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NotebookImportError);
    return (error as NotebookImportError).message;
  };

  it('refuses an archive member that inflates past its declared size and the limit', async () => {
    const bytes = zip([
      { name: '_rels/.rels', content: rels([['rId1', 'officeDocument', 'word/document.xml']]) },
      { name: 'word/document.xml', content: Buffer.alloc(40 * 1024 * 1024), declaredSize: 100 },
    ]);
    expect(await refusal(file('bomba.docx', bytes))).toBe('Il documento, una volta decompresso, supera i limiti di importazione.');
  });

  it('refuses unsupported formats honestly', async () => {
    expect(await refusal(file('foto.bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(64)])))).toBe('Questo formato di immagine non è supportato: usa PNG, JPEG, WebP o GIF.');
    expect(await refusal(file('vecchio.doc', Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]))))
      .toContain('Office 97-2003');
    expect(await refusal(file('dati.bin', randomBytes(4096)))).toBe('Formato non supportato: il file non è un documento di testo riconosciuto.');
    expect(await refusal(file('cartella.zip', zip([{ name: 'a.txt', content: 'ciao' }])))).toContain('Gli archivi ZIP non sono supportati');
    expect(await refusal({ kind: 'url', url: 'http://example.com/pagina' })).toBe('Sono ammessi solo indirizzi https.');
  });
});
