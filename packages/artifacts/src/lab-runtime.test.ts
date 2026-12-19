// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountLab } from './lab-runtime';

type Seen = { notified: [string, string | number | boolean][]; failures: string[] };

async function mount(source: string, initial: Record<string, string | number | boolean> = {}) {
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  const seen: Seen = { notified: [], failures: [] };
  const stop = await mountLab(source, root, (name, value) => seen.notified.push([name, value]), (diagnostic) => seen.failures.push(diagnostic), initial);
  return { root, seen, stop };
}

function fire(element: Element, type: string, init: EventInit = {}): void {
  element.dispatchEvent(new Event(type, { bubbles: true, ...init }));
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('mountLab: generated document and native controls', () => {
  it('runs a full page with head styles, several scripts and DOMContentLoaded, and updates output on input', async () => {
    const { root, seen, stop } = await mount(`<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Lab</title>
      <style>.big { font-size: 2em }</style><script>var factor = 3;</script></head>
      <body><label for="k">k</label><input id="k" type="range" min="0" max="10" value="2"><output id="out" class="big"></output>
      <script>
        const k = document.getElementById('k');
        const out = document.querySelector('#out');
        function show() { out.textContent = 'k·3 = ' + Number(k.value) * factor; }
        document.addEventListener('DOMContentLoaded', show);
        k.addEventListener('input', show);
      </script></body></html>`);
    expect(root.querySelector('style')!.textContent).toContain('.big');
    expect(root.querySelector('output')!.textContent).toBe('k·3 = 6');
    const slider = root.querySelector('input')!;
    slider.value = '5';
    fire(slider, 'input');
    expect(root.querySelector('output')!.textContent).toBe('k·3 = 15');
    expect(seen.notified).toEqual([['k', 5]]);
    expect(root.querySelector('script')).toBeNull();
    stop();
    expect(root.childNodes.length).toBe(0);
  });

  it('restores earlier control values by id and radio group before the script reads them', async () => {
    const { root } = await mount(`<input id="n" type="number" value="1"><input id="on" type="checkbox">
      <input type="radio" name="mode" value="a" checked><input type="radio" name="mode" value="b"><select id="s"><option>x</option><option>y</option></select>
      <p id="p"></p><script>
        const mode = document.querySelectorAll('input[name=mode]').filter(function (r) { return r.checked; })[0].value;
        document.getElementById('p').textContent = [document.getElementById('n').value, document.getElementById('on').checked, mode, document.getElementById('s').value].join('|');
      </script>`, { n: 7, on: true, mode: 'b', s: 'y', ignored: 'z' });
    expect(root.querySelector('#p')!.textContent).toBe('7|true|b|y');
  });

  it('reports checkbox, radio, select and button interactions with their values', async () => {
    const { root, seen } = await mount(`<input id="c" type="checkbox"><input type="radio" name="g" value="uno"><select id="s"><option value="a">a</option><option value="b">b</option></select><button id="go">Vai</button>`);
    const box = root.querySelector<HTMLInputElement>('#c')!;
    box.checked = true; fire(box, 'change');
    const radio = root.querySelector<HTMLInputElement>('[name=g]')!;
    radio.checked = true; fire(radio, 'change');
    const select = root.querySelector<HTMLSelectElement>('#s')!;
    select.value = 'b'; fire(select, 'change');
    root.querySelector<HTMLButtonElement>('#go')!.click();
    expect(seen.notified).toEqual([['c', true], ['g', 'uno'], ['s', 'b'], ['go', true]]);
    expect(root.querySelector('button')!.getAttribute('type')).toBe('button');
  });

  it('accepts guest interaction messages only while a real event is handled', async () => {
    const { root, seen } = await mount(`<button id="b">+</button><script>
      var n = 0;
      parent.postMessage({ type: 'interaction', value: { name: 'avvio', value: 1 } }, '*');
      document.getElementById('b').onclick = function () { n++; parent.postMessage({ type: 'interaction', value: { name: 'conteggio', value: n } }, '*'); };
    </script>`);
    root.querySelector('button')!.click();
    expect(seen.notified).toEqual([['conteggio', 1], ['b', true]]);
  });

  it('builds safe SVG shapes and keyboard-driven state from the guest', async () => {
    const { root } = await mount(`<svg id="plot" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><line x1="0" y1="50" x2="100" y2="50" stroke="#999"/></svg><span id="t">0</span><script>
      var svg = document.getElementById('plot'), x = 10;
      var dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('cx', x); dot.setAttribute('cy', 50); dot.setAttribute('r', 4); dot.style.fill = 'tomato';
      svg.appendChild(dot);
      document.addEventListener('keydown', function (e) { if (e.key === 'ArrowRight') { x += 5; dot.setAttribute('cx', x); document.getElementById('t').textContent = String(x); } });
    </script>`);
    const circle = root.querySelector('circle')!;
    expect(circle.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(circle.getAttribute('style')).toContain('tomato');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(circle.getAttribute('cx')).toBe('15');
    expect(root.querySelector('#t')!.textContent).toBe('15');
  });

  it('draws on a canvas through checked 2D operations', async () => {
    const calls: unknown[][] = [];
    const recorder = { fillRect: (...a: unknown[]) => calls.push(['fillRect', ...a]), arc: (...a: unknown[]) => calls.push(['arc', ...a]), beginPath: () => calls.push(['beginPath']), fill: () => calls.push(['fill']), set fillStyle(v: string) { calls.push(['fillStyle', v]); } };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => recorder as unknown as CanvasRenderingContext2D);
    await mount(`<canvas id="c" width="200" height="100"></canvas><script>
      var ctx = document.getElementById('c').getContext('2d');
      ctx.fillStyle = 'rgb(0, 128, 255)'; ctx.fillRect(0, 0, 20, 10); ctx.beginPath(); ctx.arc(50, 50, 10, 0, Math.PI * 2); ctx.fill();
    </script>`);
    expect(calls).toEqual([['fillStyle', 'rgb(0, 128, 255)'], ['fillRect', 0, 0, 20, 10], ['beginPath'], ['arc', 50, 50, 10, 0, Math.PI * 2, false], ['fill']]);
    await expect(mount(`<canvas id="c"></canvas><script>document.getElementById('c').getContext('2d').fillRect(0, 0, NaN, 1);</script>`)).rejects.toThrow('Numero non valido');
    await expect(mount(`<canvas id="c"></canvas><script>document.getElementById('c').getContext('2d').drawImage();</script>`)).rejects.toThrow('Errore nello script');
  });

  it('animates with requestAnimationFrame and timers under injected time, and stops them on cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const { root, stop } = await mount(`<p id="f">0</p><p id="t">0</p><script>
      var frames = 0, ticks = 0;
      function step() { frames++; document.getElementById('f').textContent = String(frames); requestAnimationFrame(step); }
      requestAnimationFrame(step);
      setInterval(function () { ticks++; document.getElementById('t').textContent = String(ticks); }, 100);
    </script>`);
    vi.advanceTimersByTime(250);
    expect(Number(root.querySelector('#f')!.textContent)).toBeGreaterThanOrEqual(10);
    expect(root.querySelector('#t')!.textContent).toBe('2');
    const paragraph = root.querySelector('#f')!;
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(paragraph.isConnected).toBe(false);
  });

  it('stops the lab and reports once when a callback throws', async () => {
    const { root, seen } = await mount(`<button id="b">x</button><p id="p">0</p><script>
      var n = 0; document.getElementById('b').addEventListener('click', function () { n++; document.getElementById('p').textContent = String(n); if (n === 2) undefinedFunction(); });
    </script>`);
    const button = root.querySelector('button')!;
    button.click(); button.click(); button.click();
    expect(root.querySelector('#p')!.textContent).toBe('2');
    expect(seen.failures).toHaveLength(1);
    expect(seen.failures[0]).toMatch(/^Errore nello script: .*undefinedFunction/);
  });

  it('can mount again after many labs in a row', async () => {
    for (let index = 0; index < 5; index++) {
      const { root, stop } = await mount(`<p id="p"></p><script>document.getElementById('p').textContent = 'giro ${index}';</script>`);
      expect(root.textContent).toBe(`giro ${index}`);
      stop();
    }
  });
});

describe('mountLab: honest refusals', () => {
  it.each([
    ['<img src="x.png">', 'Elemento non ammesso: <img>'],
    ['<iframe></iframe>', 'Elemento non ammesso: <iframe>'],
    ['<a href="https://example.com">x</a>', 'Elemento non ammesso: <a>'],
    ['<form><input></form>', 'Elemento non ammesso: <form>'],
    ['<video></video>', 'Elemento non ammesso: <video>'],
    ['<head><link rel="stylesheet" href="x.css"></head>', 'Elemento non ammesso: <link>'],
    ['<head><base href="https://example.com/"></head>', 'Elemento non ammesso: <base>'],
    ['<head><meta http-equiv="refresh" content="0;url=https://example.com"></head>', 'Elemento non ammesso: <meta>'],
    ['<button onclick="x()">x</button>', 'Gestore in linea non ammesso: onclick'],
    ['<body onload="x()"></body>', 'Gestore in linea non ammesso: onload'],
    ['<svg><use xlink:href="#a"/></svg>', 'Elemento SVG non ammesso: <use>'],
    ['<svg><rect xlink:href="#a"/></svg>', 'Attributo non ammesso: xlink:href'],
    ['<svg><a href="https://example.com"><text>x</text></a></svg>', 'Elemento SVG non ammesso: <a>'],
    ['<svg><rect><animate attributeName="x"/></rect></svg>', 'Elemento SVG non ammesso: <animate>'],
    ['<svg><foreignObject></foreignObject></svg>', 'Elemento SVG non ammesso: <foreignObject>'],
    ['<svg><rect fill="url(https://example.com/a)"/></svg>', 'Riferimento esterno non ammesso'],
    ['<math><mi>x</mi></math>', 'Spazio dei nomi non ammesso'],
    ['<style>@import "x.css";</style>', 'Stile non ammesso: «@import»'],
    ['<div style="background: url(x.png)"></div>', 'Stile non ammesso: «url(»'],
    ['<style>div { background: u\\72l(x.png) }</style>', 'escape'],
    ['<div id="constructor"></div>', 'Nome non ammesso'],
    ['<input type="file">', 'Tipo di input non ammesso'],
    ['<script src="https://example.com/a.js"></script>', 'Attributo di script non ammesso: src'],
    ['<script type="module">import x from "y";</script>', 'Attributo di script non ammesso: type'],
    ['<template><p>x</p></template>', 'Elemento non ammesso: <template>'],
  ])('refuses %s', async (source, message) => {
    const root = document.createElement('div');
    await expect(mountLab(source, root, () => undefined, () => undefined, {})).rejects.toThrow(message);
    expect(root.childNodes.length).toBe(0);
  });

  it.each([
    ['document.body.innerHTML = "<img src=x>";', 'innerHTML non supportato'],
    ['fetch("https://example.com");', 'fetch'],
    ['document.getElementById("p").src = "x";', 'proprietà non supportata «src»'],
    ['document.getElementById("p").setAttribute("onclick", "x()");', 'Gestore in linea non ammesso'],
    ['document.getElementById("p").style.background = "url(x.png)";', 'Stile non ammesso'],
    ['document.createElement("img");', 'Elemento non ammesso: <img>'],
    ['document.createElement("script");', 'Elemento non ammesso: <script>'],
    ['document.getElementById("p").addEventListener("mouseover", function () {});', 'Evento non supportato'],
    ['setTimeout("alert(1)", 10);', 'serve una funzione'],
    ['window.location = "https://example.com";', 'location non è disponibile'],
    ['localStorage.setItem("a", "b");', 'localStorage non è disponibile'],
  ])('fails honestly on unsupported guest code: %s', async (script, message) => {
    await expect(mount(`<p id="p"></p><script>${script}</script>`)).rejects.toThrow(message);
  });

  it('interrupts an endless loop, bounds memory and host operations', async () => {
    await expect(mount('<script>while (true) {}</script>')).rejects.toThrow('Tempo di esecuzione esaurito');
    await expect(mount('<script>var a = []; while (true) a.push(new Array(100000).fill(1));</script>')).rejects.toThrow(/Memoria esaurita|Tempo di esecuzione esaurito/);
    await expect(mount('<p id="p"></p><script>var p = document.getElementById("p"); for (var i = 0; i < 100000; i++) { try { p.setAttribute("x", i); } catch (e) {} }</script>')).rejects.toThrow('Troppe operazioni sul documento');
  });

  it('exposes no host object to the guest', async () => {
    const { root } = await mount(`<p id="p"></p><script>
      document.getElementById('p').textContent = [typeof h, typeof process, typeof require, typeof fetch, typeof XMLHttpRequest, typeof WebAssembly, document.body === document.getElementById('p').parentElement].join(',');
    </script>`);
    expect(root.querySelector('#p')!.textContent).toBe('undefined,undefined,undefined,undefined,undefined,undefined,true');
  });
});
