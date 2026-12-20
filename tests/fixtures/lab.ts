export const acceleration = `<h3>Che cosa succede se raddoppi la massa?</h3>
<p>L’accelerazione resta pari a 3 m/s². Muovi il cursore e confronta la forza.</p>
<label for="massa">Massa (kg)</label><input id="massa" type="range" min="1" max="10" value="2">
<svg viewBox="0 0 310 38"><rect id="barra" x="1" y="4" width="60" height="30" rx="4" fill="#3872be"/></svg>
<output id="forza"></output>
<script>
const kg = document.getElementById('massa');
function draw() {
  const forza = Number(kg.value) * 3;
  document.getElementById('barra').setAttribute('width', String(forza * 10));
  document.getElementById('forza').textContent = kg.value + ' kg → ' + forza + ' N';
}
kg.addEventListener('input', draw);
parent.postMessage({type:'interaction',value:{name:'spoof',value:1}}, '*');
draw();
</script>`;

export const oscillation = `<h3>Dove cambia il verso?</h3>
<canvas id="moto" width="310" height="90"></canvas><p><button id="pausa">Pausa</button></p>
<script>
const ctx = document.getElementById('moto').getContext('2d');
const button = document.getElementById('pausa');
let moving = true;
let t = 0;
function oscillate() {
  ctx.clearRect(0,0,310,90);
  ctx.fillStyle = '#3872be';
  ctx.fillRect(141 + 115 * Math.sin(t),25,28,40);
  if (moving) t += 0.035;
  requestAnimationFrame(oscillate);
}
button.addEventListener('click', () => { moving = !moving; button.textContent = moving ? 'Pausa' : 'Continua'; });
oscillate();
</script>`;

/** Each keypress is a separate call to the guest. The current row is the only one that should stay live. */
export const replacementCounter = `<output id="total"></output><script>
const out = document.getElementById('total');
let count = 0;
document.addEventListener('keydown', e => {
  if (e.key !== 'u') return;
  for (let i=0; i<100; i++) {
    const next = document.createElement('span'); out.replaceChildren(next); next.append(String(++count));
  }
});
</script>`;
