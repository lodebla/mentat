import { render } from 'pele';

process.once('message', (source) => {
  try {
    if (typeof source !== 'string') throw new Error('Invalid diagram source.');
    const result = render(source, { links: false, images: false });
    process.send?.({ svg: result.svg }, () => process.exit(0));
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : 'Rendering failed.' }, () => process.exit(1));
  }
});
