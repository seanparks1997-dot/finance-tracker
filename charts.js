// Small dependency-free SVG line chart with a crosshair tooltip.

const NS = 'http://www.w3.org/2000/svg';

function niceTicks(min, max, count = 4) {
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    min -= pad;
    max += pad;
  }
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

export function compactMoney(v) {
  const a = Math.abs(v);
  const s = v < 0 ? '−' : '';
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, '')}k`;
  return `${s}$${Math.round(a)}`;
}

function el(name, attrs = {}, parent) {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

/**
 * opts: {
 *   dates: Date[],
 *   series: [{ name, color (css), values: number[] }],
 *   format: (v) => string,         // tooltip value format
 *   height?: number,
 * }
 */
export function lineChart(host, opts) {
  host.innerHTML = '';
  host.classList.add('chart');
  const { dates, series, format } = opts;
  const height = opts.height || 200;
  if (dates.length < 2) {
    host.innerHTML = '<p class="muted small chart-empty">The chart appears after your second check-in.</p>';
    return;
  }

  if (series.length > 1) {
    const legend = document.createElement('div');
    legend.className = 'legend';
    legend.innerHTML = series
      .map((s) => `<span><i style="background:${s.color}"></i>${s.name}</span>`)
      .join('');
    host.appendChild(legend);
  }

  const width = Math.max(260, host.clientWidth || 320);
  const m = { t: 10, r: 12, b: 24, l: 48 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;
  const all = series.flatMap((s) => s.values).filter((v) => v != null);
  const ticks = niceTicks(Math.min(...all), Math.max(...all));
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const t0 = dates[0].getTime();
  const t1 = dates[dates.length - 1].getTime();
  const x = (d) => m.l + ((d.getTime() - t0) / (t1 - t0 || 1)) * iw;
  const y = (v) => m.t + ih - ((v - y0) / (y1 - y0 || 1)) * ih;

  const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img' });
  svg.setAttribute('aria-label', series.map((s) => s.name).join(', ') + ' over time');
  host.appendChild(svg);

  for (const t of ticks) {
    el('line', { x1: m.l, x2: width - m.r, y1: y(t), y2: y(t), class: t === 0 ? 'axis' : 'grid' }, svg);
    el('text', { x: m.l - 6, y: y(t) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = compactMoney(t);
  }
  const fmtDate = (d) => d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
  el('text', { x: m.l, y: height - 6, class: 'tick', 'text-anchor': 'start' }, svg).textContent = fmtDate(dates[0]);
  el('text', { x: width - m.r, y: height - 6, class: 'tick', 'text-anchor': 'end' }, svg).textContent =
    fmtDate(dates[dates.length - 1]);

  for (const s of series) {
    const d = s.values
      .map((v, i) => (v == null ? null : `${x(dates[i]).toFixed(1)},${y(v).toFixed(1)}`))
      .filter(Boolean)
      .map((p, i) => (i ? 'L' : 'M') + p)
      .join('');
    el('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
    const li = s.values.length - 1;
    if (s.values[li] != null) {
      el('circle', { cx: x(dates[li]), cy: y(s.values[li]), r: 4, fill: s.color, class: 'endpoint' }, svg);
    }
  }

  // Hover / touch layer
  const cross = el('line', { y1: m.t, y2: m.t + ih, class: 'crosshair', visibility: 'hidden' }, svg);
  const dots = series.map((s) => el('circle', { r: 5, fill: s.color, class: 'hoverdot', visibility: 'hidden' }, svg));
  const tip = document.createElement('div');
  tip.className = 'tooltip';
  tip.hidden = true;
  host.appendChild(tip);
  const hit = el('rect', { x: m.l, y: 0, width: iw, height, fill: 'transparent' }, svg);

  const show = (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * width;
    let best = 0;
    dates.forEach((d, i) => {
      if (Math.abs(x(d) - px) < Math.abs(x(dates[best]) - px)) best = i;
    });
    const cx = x(dates[best]);
    cross.setAttribute('x1', cx);
    cross.setAttribute('x2', cx);
    cross.setAttribute('visibility', 'visible');
    series.forEach((s, i) => {
      const v = s.values[best];
      dots[i].setAttribute('visibility', v == null ? 'hidden' : 'visible');
      if (v != null) {
        dots[i].setAttribute('cx', cx);
        dots[i].setAttribute('cy', y(v));
      }
    });
    tip.innerHTML =
      `<div class="tip-date">${dates[best].toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</div>` +
      series
        .filter((s) => s.values[best] != null)
        .map((s) => `<div><i style="background:${s.color}"></i>${s.name}<b>${format(s.values[best])}</b></div>`)
        .join('');
    tip.hidden = false;
    const left = (cx / width) * rect.width;
    tip.style.left = `${Math.min(Math.max(left, 70), rect.width - 70)}px`;
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
    tip.hidden = true;
  };
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointerleave', hide);
}
