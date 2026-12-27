export function distinctExampleValues(values: readonly [string, string, string]): boolean {
  const seen = new Set<string>();
  for (const raw of values) {
    const value = raw.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
      .toUpperCase().toLowerCase().normalize('NFKC').replace(/(?<=\d)[\s'’]+(?=\d{3}(?!\d))/gu, '');
    const numbers = value.match(/[+−-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)/gu);
    if (!numbers) {
      const word = value.replace(/[^\p{L}\p{M}\p{N}\p{S}]/gu, '');
      if (!/[\p{L}\p{N}\p{S}]/u.test(word) || seen.has(word)) return false;
      seen.add(word);
      continue;
    }
    if (numbers.length !== 1) return false;
    const number = numbers[0]!;
    const [integer = '', fraction = ''] = number.replace(/^[+−-]/, '').split(/[.,]/);
    const whole = integer.replace(/^0+/, '') || '0';
    const digits = fraction.replace(/0+$/, '');
    const sign = /^[−-]/u.test(number) && (whole !== '0' || digits) ? '-' : '';
    // Preserve the predicate or version family, but not a unit or a label on a plain number.
    const prefix = value.slice(0, value.indexOf(number)).replace(/\s/gu, '');
    const condition = /^[\p{L}\p{M}]+[<=>/]$/u.test(prefix) ? prefix : '';
    const decimal = condition + sign + whole + (digits ? `.${digits}` : '');
    if (seen.has(decimal)) return false;
    seen.add(decimal);
    const couldBeThousands = fraction.length === 3 && /^[1-9]\d{0,2}$/.test(integer);
    if (couldBeThousands) {
      const grouped = condition + sign + integer + fraction;
      if (seen.has(grouped)) return false;
      seen.add(grouped);
    }
  }
  return true;
}
