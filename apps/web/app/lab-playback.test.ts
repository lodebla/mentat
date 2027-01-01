import { describe, expect, it } from 'vitest';
import type { ArtifactVersion } from '@mentat/contract';
import { labOrigin } from './lab-origin';
import { initialPlayback, playback } from './lab-playback';

const program: ArtifactVersion = {
  artifactId: '00000000-0000-4000-8000-000000000001', artifactVersion: 1, type: 'animation',
  source: '<p>La coda si allunga</p>', svg: '<svg/>', semanticSummary: 'Arrivano più pezzi di quanti ne escano.',
};

describe('Avvio del laboratorio', () => {
  it('non considera un punto finale o una porta diversa come un altro host', () => {
    expect(labOrigin('https://studio.example.', 'studio.example')).toBeNull();
    expect(labOrigin('https://studio.example:4443', 'studio.example.')).toBeNull();
    expect(labOrigin('https://lab.example', 'studio.example')).toBe('https://lab.example');
  });

  it('una risposta tardiva non apre il laboratorio, nemmeno durante una riprova', () => {
    const first = playback(initialPlayback, { type: 'show', animation: false });
    const late = { type: 'loaded', attempt: first.attempt, program } as const;
    const timeout = playback(first, { type: 'timeout', attempt: first.attempt });
    expect(playback(timeout, late)).toMatchObject({ phase: 'timeout', program: null });
    const retry = playback(timeout, { type: 'start' });
    expect(playback(retry, late)).toMatchObject({ phase: 'loading', program: null });
    expect(playback(retry, { type: 'timeout', attempt: first.attempt }).phase).toBe('loading');
    expect(playback(retry, { type: 'timeout', attempt: retry.attempt }).phase).toBe('timeout');
  });

  it('non sostituisce un guasto con una scadenza, né riavvia il programma quando torna in vista', () => {
    const first = playback(initialPlayback, { type: 'start' });
    const { attempt } = first;
    const starting = playback(first, { type: 'loaded', attempt, program });
    const ready = playback(starting, { type: 'ready', attempt });
    const failed = playback(ready, { type: 'failure', attempt });
    expect(playback(failed, { type: 'timeout', attempt }).phase).toBe('failed');
    const hidden = playback(failed, { type: 'stop' });
    expect(playback(hidden, { type: 'show', animation: false })).toMatchObject({ phase: 'failed', program: null });
    const retry = playback(hidden, { type: 'start' });
    expect(playback(retry, { type: 'failure', attempt }).phase).toBe('loading');
  });

  it('fermare un’animazione prima o dopo l’avvio richiede un nuovo comando esplicito', () => {
    const enter = { type: 'show', animation: true } as const;
    const offer = playback(initialPlayback, enter);
    expect(offer.phase).toBe('idle');
    const first = playback(offer, { type: 'start' });
    const { attempt } = first;
    const loaded = { type: 'loaded', attempt, program } as const;
    const running = playback(playback(first, loaded), { type: 'ready', attempt });
    expect(running.phase).toBe('ready');
    expect(playback(first, { type: 'failure', attempt }).opened).toBe(false);
    for (const stage of [first, running]) {
      const stopped = playback(stage, { type: 'stop' });
      expect(stopped.opened).toBe(stage === running);
      expect(playback(stopped, loaded)).toMatchObject({ phase: 'idle', program: null });
      expect(playback(stopped, enter).phase).toBe('idle');
      expect(playback(stopped, { type: 'start' }).phase).toBe('loading');
    }
  });
});
