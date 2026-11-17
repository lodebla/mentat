import { describe, expect, it } from 'vitest';
import { checkDiagramSource } from './diagram-source';

const codes = (source: string) => {
  const result = checkDiagramSource(source);
  return result.ok ? [] : result.issues.map((issue) => issue.code);
};

describe('checkDiagramSource', () => {
  it.each([
    ['flowchart TD\n  A[Richiesta] --> B{Valida?}\n  B -->|sì| C[Salva]:::highlight\n  B -->|no| D[Errore]:::warning', 'flowchart'],
    ['graph LR\n  A --> B\n  class A,B muted', 'flowchart'],
    ['sequenceDiagram\n  participant U as Utente\n  U->>API: POST /projects\n  API-->>U: accepted', 'sequence'],
    ['stateDiagram-v2\n  [*] --> Aperta\n  Aperta --> Valutata: esito', 'state'],
    ['classDiagram\n  class Animale {\n    +String nome\n    +verso() String\n  }\n  Animale <|-- Cane', 'class'],
    ['erDiagram\n  LEARNER ||--o{ PROJECT : possiede', 'er'],
  ])('accepts an allowed diagram', (source, type) => {
    expect(checkDiagramSource(source)).toEqual({ ok: true, type });
  });

  it.each([
    ['pie title Quote\n  "A": 40', 'type_not_allowed'],
    ['gantt\n  title Piano', 'type_not_allowed'],
    ['mindmap\n  root((idea))', 'type_not_allowed'],
    ['---\nconfig:\n  theme: dark\n---\nflowchart TD\n  A --> B', 'frontmatter'],
    ['%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A --> B', 'directive'],
    ['flowchart TD\n  %%{ init: {} }%%\n  A --> B', 'directive'],
    ['flowchart TD\n  A --> B\n  click A callback "tip"', 'click'],
    ['flowchart TD\n  A --> B\n  click A href "https://example.com"', 'click'],
    ['sequenceDiagram\n  participant A\n  link A: Dashboard @ https://example.com', 'click'],
    ['flowchart TD\n  A --> B\n  style A fill:#f00', 'style'],
    ['flowchart TD\n  A --> B\n  classDef red fill:#f00', 'style'],
    ['flowchart TD\n  A --> B\n  linkStyle 0 stroke:#f00', 'style'],
    ['flowchart TD\n A-->B; style A fill:red', 'style'],
    ['flowchart TD\n A-->B; classDef red fill:red', 'style'],
    ['flowchart TD\n A-->B; linkStyle default stroke:red', 'style'],
    ['flowchart TD\n A-->B; click A callback', 'click'],
    ['flowchart TD\n  A["<b>grassetto</b>"] --> B', 'html'],
    ['flowchart TD\n  A["riga<br/>due"] --> B', 'html'],
    ['flowchart TD\n  A@{ img: "https://example.com/x.png", label: "x" } --> B', 'image_or_icon'],
    ['flowchart TD\n  A@{ icon: "fa:user" } --> B', 'image_or_icon'],
    ['flowchart TD\n  A[fa:fa-user Utente] --> B', 'image_or_icon'],
    ['flowchart TD\n  A["$$x^2$$"] --> B', 'formula'],
    ['flowchart TD\n  A[vedi https://example.com] --> B', 'link'],
    ['flowchart TD\n  A --> B:::rosso', 'class_not_allowed'],
    ['flowchart TD\n  A --> B\n  class A rosso', 'class_not_allowed'],
    [`flowchart TD\n  A[${'x'.repeat(81)}] --> B`, 'label_too_long'],
    [`sequenceDiagram\n  A->>B: ${'x'.repeat(81)}`, 'label_too_long'],
    ['', 'empty'],
    ['  \n \n', 'empty'],
  ])('refuses %j with %s', (source, code) => {
    expect(codes(source)).toContain(code);
  });

  it('reports the line of each violation', () => {
    const result = checkDiagramSource('flowchart TD\n  A --> B\n  style A fill:#f00\n  click B callback');
    expect(result).toMatchObject({ ok: false, issues: [{ code: 'style', line: 3 }, { code: 'click', line: 4 }] });
  });

  it('applies the character limit', () => {
    const long = `flowchart TD\n${Array.from({ length: 600 }, (_, index) => `  N${index} --> N${index + 1}`).join('\n')}`;
    expect(long.length).toBeGreaterThan(5_000);
    expect(codes(long)).toEqual(['too_long']);
    expect(checkDiagramSource(long, { maxCharacters: 50_000, maxLabelCharacters: 80 }).ok).toBe(true);
  });

  it('accepts labels at exactly eighty characters', () => {
    expect(checkDiagramSource(`flowchart TD\n  A[${'x'.repeat(80)}] --> B`).ok).toBe(true);
  });
});
