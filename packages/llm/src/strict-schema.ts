/**
 * OpenAI's strict mode accepts a subset of JSON Schema (https://developers.openai.com/api/docs/guides/structured-outputs,
 * «Supported schemas»): every property of an object is required, `additionalProperties` is false, and only the keywords listed
 * here constrain a value. The tool contracts stay as they are written: `toStrictToolSchema` derives what is sent, and
 * `dropStrictNulls` brings the arguments received back to the contract.
 */
const STRICT_KEYWORDS = new Set([
  'type', 'description', 'title', 'enum', 'const', 'anyOf', 'items', 'properties', 'required', 'additionalProperties',
  'multipleOf', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems',
]);
const STRICT_FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);
/** A lookaround or a `\u` escape: outside the regular expressions a constrained decoder can follow. */
const COMPLEX_PATTERN = /\(\?[=!<]|\\u/;
/** Constraints strict mode cannot enforce: the model reads them in the description, and the contract still checks the arguments. */
const DESCRIBED_KEYWORDS = new Set(['minLength', 'maxLength', 'uniqueItems', 'format', 'pattern']);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function allowsNull(schema: Record<string, unknown>): boolean {
  if (schema.type === 'null' || schema.const === null) return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  return Array.isArray(schema.anyOf) && schema.anyOf.some((variant) => allowsNull(record(variant) ?? {}));
}

/**
 * The schema of a tool as strict mode accepts it. An optional property becomes required and nullable (the model sends `null`
 * where it would have omitted it), every object refuses unknown properties, and a constraint outside the subset moves to the
 * description. An intersection of plain values (a path that is also a non-blank text) becomes one schema with the keywords of
 * its members. The source schema is not modified.
 */
export function toStrictToolSchema(schema: unknown): unknown {
  const source = record(schema);
  if (!source) return schema;
  const members = Array.isArray(source.allOf) ? source.allOf.map((member) => record(toStrictToolSchema(member)) ?? {}) : [];
  const strict: Record<string, unknown> = Object.assign({}, ...members);
  const described: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    const supported = key === 'format' ? STRICT_FORMATS.has(String(value))
      : key === 'pattern' ? !COMPLEX_PATTERN.test(String(value))
        : STRICT_KEYWORDS.has(key);
    if (supported) strict[key] = value;
    else if (DESCRIBED_KEYWORDS.has(key)) described.push(`${key}: ${JSON.stringify(value)}`);
  }
  const descriptions = [...members.map((member) => member.description), source.description, described.length > 0 ? `(${described.join(', ')})` : undefined]
    .filter((description) => typeof description === 'string');
  if (descriptions.length > 0) strict.description = descriptions.join(' ');
  if (Array.isArray(source.anyOf)) strict.anyOf = source.anyOf.map(toStrictToolSchema);
  if (record(source.items)) strict.items = toStrictToolSchema(source.items);
  const properties = record(source.properties);
  if (properties) {
    const required = new Set(Array.isArray(source.required) ? source.required : []);
    strict.properties = Object.fromEntries(Object.entries(properties).map(([key, property]) => {
      const strictProperty = toStrictToolSchema(property);
      const optional = !required.has(key) && !allowsNull(record(strictProperty) ?? {});
      return [key, optional ? { anyOf: [strictProperty, { type: 'null' }] } : strictProperty];
    }));
    strict.required = Object.keys(properties);
  }
  if (source.type === 'object') strict.additionalProperties = false;
  return strict;
}

/** The values a schema made only of literals accepts: one `const`, or a union of them. */
function literalsOf(schema: Record<string, unknown>): unknown[] | undefined {
  if ('const' in schema) return [schema.const];
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf.map(record) : [];
  return variants.length > 0 && variants.every((variant) => variant !== undefined && 'const' in variant) ? variants.map((variant) => variant?.const) : undefined;
}

/**
 * Whether a value has the shape of one variant of a union: its JSON type, its literal and, for an object, its property names
 * and literal properties. Shallow on purpose: the value still carries the nulls of strict mode.
 */
function fits(schema: unknown, value: unknown): boolean {
  const node = record(schema);
  if (!node) return true;
  if (Array.isArray(node.anyOf)) return node.anyOf.some((variant) => fits(variant, value));
  if ('const' in node) return node.const === value;
  if (node.type === 'null') return value === null;
  if (node.type === 'array') return Array.isArray(value);
  if (node.type === 'object') {
    const object = record(value);
    const properties = record(node.properties) ?? {};
    const required = Array.isArray(node.required) ? node.required : [];
    return object !== undefined && Object.entries(object).every(([key, item]) => {
      const property = record(properties[key]);
      if (property === undefined) return false;
      if (item === null && !required.includes(key)) return true;
      return literalsOf(property)?.includes(item) ?? true;
    });
  }
  if (node.type === 'string' || node.type === 'boolean') return typeof value === node.type;
  if (node.type === 'number' || node.type === 'integer') return typeof value === 'number';
  return true;
}

/**
 * The arguments of a tool call as its contract reads them: a `null` sent for an optional property that does not accept null
 * is the strict-mode spelling of an omitted property, and is removed. Everything else is returned as received. It reads the
 * schema as plain JSON Schema: a provider session may hold a serialized copy of the tool.
 */
export function dropStrictNulls(schema: unknown, value: unknown): unknown {
  const node = record(schema);
  if (!node) return value;
  if (Array.isArray(node.anyOf)) {
    const variant = node.anyOf.find((candidate) => fits(candidate, value));
    return variant === undefined ? value : dropStrictNulls(variant, value);
  }
  if (Array.isArray(value)) return record(node.items) ? value.map((item) => dropStrictNulls(node.items, item)) : value;
  const object = record(value);
  const properties = record(node.properties);
  if (!object || !properties) return value;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) {
    const property = record(properties[key]);
    if (item === null && property !== undefined && !required.has(key) && !allowsNull(property)) continue;
    result[key] = property === undefined ? item : dropStrictNulls(property, item);
  }
  return result;
}
