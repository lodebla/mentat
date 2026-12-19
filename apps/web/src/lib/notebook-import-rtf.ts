import type { DocumentBuilder } from './notebook-import-document';

/** Destinations whose content is not document text. */
const SKIPPED: Record<string, true> = {
  fonttbl: true, colortbl: true, stylesheet: true, info: true, pict: true, header: true, headerl: true, headerr: true, headerf: true,
  footer: true, footerl: true, footerr: true, footerf: true, object: true, themedata: true, colorschememapping: true, latentstyles: true,
  datastore: true, xmlnstbl: true, listtable: true, listoverridetable: true, rsidtbl: true, generator: true, fldinst: true,
  filetbl: true, revtbl: true, mmathPr: true, pgdsctbl: true, bkmkstart: true, bkmkend: true, wgrffmtfilter: true, nonshppict: true,
};
const SYMBOLS: Record<string, string> = {
  par: '\n', line: '\n', sect: '\n\n', page: '\n\n', tab: '\t', cell: '\t', row: '\n', emdash: '—', endash: '–', bullet: '•',
  lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: ' ', enspace: ' ', qmspace: ' ',
};

function codepage(code: number): TextDecoder {
  try {
    return new TextDecoder(`windows-${code}`);
  } catch {
    return new TextDecoder('windows-1252');
  }
}

/**
 * Rich Text Format: paragraphs, tabs, Unicode and code-page characters, field results; tables as tab-separated lines.
 * Pictures, headers, footers and the other non-text destinations are skipped and pictures are reported to the reader.
 */
export function appendRtf(builder: DocumentBuilder, source: string): void {
  const states: { skip: boolean; unicodeSkip: number }[] = [];
  let state = { skip: false, unicodeSkip: 1 };
  let decoder = codepage(1252);
  let pending: number[] = [];
  let pendingSkip = 0;
  let pictures = 0;
  let groupStart = false;
  const out: string[] = [];
  const flushBytes = () => {
    if (pending.length > 0) out.push(decoder.decode(Uint8Array.from(pending)));
    pending = [];
  };
  const emit = (value: string) => {
    if (state.skip) return;
    if (pendingSkip > 0) {
      pendingSkip -= 1;
      return;
    }
    flushBytes();
    out.push(value);
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '{') {
      states.push(state);
      state = { ...state };
      groupStart = true;
      index += 1;
      continue;
    }
    if (char === '}') {
      flushBytes();
      state = states.pop() ?? { skip: false, unicodeSkip: 1 };
      pendingSkip = 0;
      groupStart = false;
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      index += 1;
      continue;
    }
    if (char !== '\\') {
      groupStart = false;
      emit(char);
      index += 1;
      continue;
    }
    const next = source[index + 1] ?? '';
    if (/[a-z]/i.test(next)) {
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(source.slice(index + 1, index + 40))!;
      const word = match[1]!;
      const parameter = match[2] === undefined ? undefined : Number.parseInt(match[2], 10);
      index += 1 + match[0].length;
      const atStart = groupStart;
      groupStart = false;
      // Word writes a picture as `{\*\shppict{\pict…}}{\nonshppict{\pict…}}`: one picture, counted once.
      if (word === 'shppict' || (word === 'pict' && !state.skip)) pictures += 1;
      if (SKIPPED[word] === true && atStart) {
        state.skip = true;
      } else if (word === 'ansicpg' && parameter !== undefined) {
        decoder = codepage(parameter);
      } else if (word === 'uc' && parameter !== undefined) {
        state.unicodeSkip = Math.max(0, parameter);
      } else if (word === 'u' && parameter !== undefined) {
        emit(String.fromCharCode(parameter < 0 ? parameter + 65_536 : parameter));
        pendingSkip = state.unicodeSkip;
      } else if (SYMBOLS[word] !== undefined) {
        emit(SYMBOLS[word]);
      }
      continue;
    }
    index += 2;
    groupStart = false;
    if (next === '*') {
      state.skip = true;
    } else if (next === "'") {
      const byte = Number.parseInt(source.slice(index, index + 2), 16);
      index += 2;
      if (state.skip || Number.isNaN(byte)) continue;
      if (pendingSkip > 0) {
        pendingSkip -= 1;
        continue;
      }
      pending.push(byte);
    } else if (next === '~') {
      emit('\u00a0');
    } else if (next === '_') {
      emit('-');
    } else if (next === '\\' || next === '{' || next === '}') {
      emit(next);
    } else if (next === '\n' || next === '\r') {
      emit('\n');
    }
  }
  flushBytes();
  builder.text(out.join(''));
  if (pictures > 0) builder.notice(`${pictures === 1 ? 'L’immagine del documento RTF non è stata importata' : `Le ${pictures} immagini del documento RTF non sono state importate`}: converti il file in DOCX o PDF per includerle.`);
}
