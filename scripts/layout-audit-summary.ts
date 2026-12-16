// `pnpm qa:layout-summary <directory>`: Markdown summary of a layout audit (docs/development.md, «Audit del layout»).
// <directory> is a MENTAT_LAYOUT_AUDIT directory or one of its viewport folders; the findings are grouped by viewport,
// rule and element, with occurrences, specs, pages and screenshots. The summary goes to stdout and to <directory>/summary.md.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

interface Row { rule: string; path: string; text: string; spec: string; test: string; urlPath: string; viewport: { width: number; height: number }; screenshot: string | null; screenshotStale?: boolean; details: Record<string, unknown> }
interface Group { viewport: string; rule: string; path: string; rows: Row[] }

const MAX_SCREENSHOTS = 5;
const directory = process.argv[2];
if (!directory) throw new Error('Usage: pnpm qa:layout-summary <directory>');

const folders = existsSync(join(directory, 'findings.jsonl')) ? [directory]
  : readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(directory, entry.name, 'findings.jsonl'))).map((entry) => join(directory, entry.name));
if (folders.length === 0) throw new Error(`No findings.jsonl under ${directory}`);

const groups = new Map<string, Group>();
for (const folder of folders) {
  const viewport = relative(directory, folder) || '.';
  for (const line of readFileSync(join(folder, 'findings.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Row;
    if (row.screenshot) row.screenshot = relative(directory, join(folder, row.screenshot));
    const key = `${viewport}|${row.rule}|${row.path}`;
    const group = groups.get(key) ?? { viewport, rule: row.rule, path: row.path, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const distinct = (values: string[]) => [...new Set(values)];
const ordered = [...groups.values()].sort((a, b) => a.viewport.localeCompare(b.viewport) || a.rule.localeCompare(b.rule) || b.rows.length - a.rows.length);
const out: string[] = ['# Audit del layout', ''];
for (const viewport of distinct(ordered.map((group) => group.viewport))) {
  const inViewport = ordered.filter((group) => group.viewport === viewport);
  out.push(`## ${viewport}`, '', '| Regola | Gruppi | Occorrenze |', '|---|---:|---:|');
  for (const rule of distinct(inViewport.map((group) => group.rule))) {
    const ofRule = inViewport.filter((group) => group.rule === rule);
    out.push(`| ${rule} | ${ofRule.length} | ${ofRule.reduce((sum, group) => sum + group.rows.length, 0)} |`);
  }
  out.push('');
  inViewport.forEach((group, index) => {
    // Fresh shots first: a stale one was taken after the element had moved or left.
    const fresh = group.rows.flatMap((row) => row.screenshot && !row.screenshotStale ? [row.screenshot] : []);
    const stale = group.rows.flatMap((row) => row.screenshot && row.screenshotStale ? [row.screenshot] : []);
    const screenshots = [...fresh, ...stale];
    out.push(`### ${viewport} #${index + 1} · ${group.rule} · ${group.rows.length}×`, '',
      `- Elemento: \`${cell(group.path)}\``,
      `- Testi: ${distinct(group.rows.map((row) => `«${cell(row.text)}»`)).slice(0, 3).join(', ')}`,
      `- Spec: ${distinct(group.rows.map((row) => row.spec)).map((spec) => `\`${spec}\``).join(', ')}`,
      `- Pagine: ${distinct(group.rows.map((row) => row.urlPath.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id'))).map((path) => `\`${path}\``).join(', ')}`,
      `- Dettagli (primo): \`${cell(JSON.stringify(group.rows[0]!.details))}\``,
      `- Screenshot (${fresh.length} validi, ${stale.length} superati): ${screenshots.slice(0, MAX_SCREENSHOTS).map((path) => `[${path}](${path})${stale.includes(path) ? ' (superato)' : ''}`).join(', ')}${screenshots.length > MAX_SCREENSHOTS ? ', …' : ''}`, '');
  });
}

const markdown = out.join('\n');
writeFileSync(join(directory, 'summary.md'), markdown);
console.log(markdown);
