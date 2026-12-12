// Small dependency-free SVG charts with hover tooltips.
// Colors come from CSS custom properties (see app.css), so text keeps text inks
// and series hues are assigned by role, not rank.
import { esc } from './core.js';

const NS = 'http://www.w3.org/2000/svg';

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function tooltip(container) {
  let tip = container.querySelector('.chart-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'chart-tip'; tip.hidden = true; container.append(tip); }
  return {
    show(htmlStr, x, y) {
      tip.innerHTML = htmlStr; tip.hidden = false;
      const cw = container.clientWidth;
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.max(4, Math.min(cw - tw - 4, x - tw / 2))}px`;
      tip.style.top = `${Math.max(0, y - tip.offsetHeight - 10)}px`;
    },
    hide() { tip.hidden = true; }
  };
}

/**
 * Line chart. series: [{ key, label, cls: 'series-1' | 'series-ref', dashed }]
 * data: array of rows; x: row => label.
 */
export function lineChart(container, { data, series, x, yFormat = String, tipFormat, height = 240 }) {
  container.classList.add('chart');
  container.innerHTML = '';
  const W = Math.max(300, container.clientWidth || 600);
  const H = height;
  const m = { t: 14, r: 12, b: 26, l: 48 };
  const iw = W - m.l - m.r; const ih = H - m.t - m.b;
  const max = niceMax(Math.max(1, ...data.flatMap((d) => series.map((s) => d[s.key] || 0))));
  const sx = (i) => m.l + (data.length <= 1 ? iw / 2 : (i * iw) / (data.length - 1));
  const sy = (v) => m.t + ih - (v / max) * ih;
  let svg = `<svg xmlns="${NS}" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${esc(series.map((s) => s.label).join(', '))}">`;
  for (let k = 0; k <= 4; k++) {
    const v = (max * k) / 4; const y = sy(v);
    svg += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}"/><text class="axis" x="${m.l - 6}" y="${y + 4}" text-anchor="end">${esc(yFormat(v))}</text>`;
  }
  const step = Math.ceil(data.length / Math.max(2, Math.floor(iw / 70)));
  data.forEach((d, i) => { if (i % step === 0 || (i === data.length - 1 && (data.length - 1) % step >= step / 2)) svg += `<text class="axis" x="${sx(i)}" y="${H - 6}" text-anchor="middle">${esc(x(d))}</text>`; });
  for (const s of series) {
    const pts = data.map((d, i) => `${sx(i).toFixed(1)},${sy(d[s.key] || 0).toFixed(1)}`).join(' ');
    svg += `<polyline class="line ${s.cls}${s.dashed ? ' dashed' : ''}" points="${pts}"/>`;
  }
  svg += `<line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>`;
  series.forEach((s, si) => { svg += `<circle class="dot ${s.cls}" r="4" cx="0" cy="0" visibility="hidden" data-s="${si}"/>`; });
  svg += `<rect class="hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/></svg>`;
  container.insertAdjacentHTML('beforeend', svg);
  container.insertAdjacentHTML('beforeend', `<div class="legend">${series.map((s) => `<span><i class="swatch ${s.cls}${s.dashed ? ' dashed' : ''}"></i>${esc(s.label)}</span>`).join('')}</div>`);
  const el = container.querySelector('svg');
  const tip = tooltip(container);
  const cross = el.querySelector('.crosshair');
  const dots = [...el.querySelectorAll('.dot')];
  const move = (ev) => {
    const r = el.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((px - m.l) / iw) * (data.length - 1))));
    const d = data[i];
    cross.setAttribute('x1', sx(i)); cross.setAttribute('x2', sx(i)); cross.setAttribute('visibility', 'visible');
    dots.forEach((dot, si) => { dot.setAttribute('cx', sx(i)); dot.setAttribute('cy', sy(d[series[si].key] || 0)); dot.setAttribute('visibility', 'visible'); });
    const body = tipFormat ? tipFormat(d) : series.map((s) => `${esc(s.label)}: <b>${esc(yFormat(d[s.key]))}</b>`).join('<br>');
    tip.show(`<div class="tip-title">${esc(x(d))}</div>${body}`, (sx(i) / W) * r.width, (Math.min(...series.map((s) => sy(d[s.key] || 0))) / H) * r.height);
  };
  const leave = () => { tip.hide(); cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); };
  el.querySelector('.hit').addEventListener('pointermove', move);
  el.querySelector('.hit').addEventListener('pointerleave', leave);
}

/** Vertical bar chart (single series). */
export function barChart(container, { data, value, label, yFormat = String, tipFormat, height = 200, highlight }) {
  container.classList.add('chart');
  container.innerHTML = '';
  const W = Math.max(280, container.clientWidth || 500);
  const H = height;
  const m = { t: 12, r: 8, b: 24, l: 40 };
  const iw = W - m.l - m.r; const ih = H - m.t - m.b;
  const max = niceMax(Math.max(1, ...data.map(value)));
  const bw = iw / data.length;
  const gap = Math.min(2, bw * 0.2);
  let svg = `<svg xmlns="${NS}" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img">`;
  for (let k = 0; k <= 4; k++) {
    const v = (max * k) / 4; const y = m.t + ih - (v / max) * ih;
    svg += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}"/><text class="axis" x="${m.l - 6}" y="${y + 4}" text-anchor="end">${esc(yFormat(v))}</text>`;
  }
  const step = Math.ceil(data.length / Math.max(2, Math.floor(iw / 34)));
  data.forEach((d, i) => {
    const v = value(d);
    const h = (v / max) * ih;
    const x0 = m.l + i * bw + gap / 2;
    const w = Math.max(1, bw - gap);
    const y = m.t + ih - h;
    const r = Math.min(4, w / 2, h);
    // rounded data-end, square baseline
    const path = h > 0 ? `M${x0},${m.t + ih} V${y + r} Q${x0},${y} ${x0 + r},${y} H${x0 + w - r} Q${x0 + w},${y} ${x0 + w},${y + r} V${m.t + ih} Z` : '';
    svg += `<g class="bar-g" data-i="${i}"><rect class="hit" x="${m.l + i * bw}" y="${m.t}" width="${bw}" height="${ih}" fill="transparent"/>${path ? `<path class="bar ${highlight && highlight(d) ? 'series-2' : 'series-1'}" d="${path}"/>` : ''}</g>`;
    if (i % step === 0) svg += `<text class="axis" x="${x0 + w / 2}" y="${H - 6}" text-anchor="middle">${esc(label(d))}</text>`;
  });
  svg += '</svg>';
  container.insertAdjacentHTML('beforeend', svg);
  const el = container.querySelector('svg');
  const tip = tooltip(container);
  el.querySelectorAll('.bar-g').forEach((g) => {
    g.addEventListener('pointerenter', () => {
      const i = +g.dataset.i; const d = data[i]; const r = el.getBoundingClientRect();
      g.classList.add('hover');
      tip.show(`<div class="tip-title">${esc(label(d))}</div>${tipFormat ? tipFormat(d) : esc(yFormat(value(d)))}`,
        ((m.l + (i + 0.5) * bw) / W) * r.width, ((m.t + ih - (value(d) / max) * ih) / H) * r.height);
    });
    g.addEventListener('pointerleave', () => { g.classList.remove('hover'); tip.hide(); });
  });
}

/** Horizontal bars with direct value labels (good for category comparisons). */
export function hBars(container, { data, value, label, valueFormat = String, sub, ref, refLabel, valueLabel = '' }) {
  container.classList.add('hbars');
  const max = Math.max(1, ...data.map((d) => Math.max(value(d), ref ? ref(d) : 0)));
  container.innerHTML = data.map((d) => {
    const pct = (value(d) / max) * 100;
    const rp = ref ? (ref(d) / max) * 100 : null;
    return `<div class="hbar" title="${esc(label(d))}: ${esc(valueFormat(value(d)))}${ref ? ` / ${esc(refLabel)} ${esc(valueFormat(ref(d)))}` : ''}">
      <div class="hbar-label">${esc(label(d))}${sub ? `<small>${esc(sub(d))}</small>` : ''}</div>
      <div class="hbar-track"><div class="hbar-fill series-1" style="width:${pct.toFixed(2)}%"></div>${rp != null ? `<div class="hbar-ref" style="left:${rp.toFixed(2)}%"></div>` : ''}</div>
      <div class="hbar-value">${esc(valueFormat(value(d)))}</div></div>`;
  }).join('') + (ref ? `<div class="legend"><span><i class="swatch series-1"></i>${esc(valueLabel)}</span><span><i class="swatch ref-tick"></i>${esc(refLabel)}</span></div>` : '');
}
