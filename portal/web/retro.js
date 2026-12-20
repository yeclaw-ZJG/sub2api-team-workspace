(function () {
  'use strict';

  const DAY = 86400000;
  const labels = { tokens: 'Token', cost: '费用', requests: '请求' };
  const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const meanNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  const dateString = day => new Date(day * DAY).toISOString().slice(0, 10);
  const clean = (v, fallback) => typeof v === 'string' && v.trim() ? v.trim() : fallback;
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = 'pcr-' + cls;
    if (text != null) node.textContent = text;
    return node;
  };
  function button(text, cls, handler) {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', handler);
    return b;
  }
  function svgNode(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }
  function icon(name) {
    const paths = {
      trend: 'M3 4v16h18M6 15l5-6 4 3 6-7m-5 0h5v5',
      distribution: 'M10 3a9 9 0 1 0 11 11H10zM14 2v8h8a9 9 0 0 0-8-8z',
      person: 'M15 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM16 4a3.5 3.5 0 0 1 0 6.6M18 14a5 5 0 0 1 4 5v1',
      model: 'M3 7.5 12 2l9 5.5v9L12 22l-9-5.5zM3 7.5l9 5 9-5M12 12.5V22M7.5 5l9 5',
      save: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
      tokens: 'M12 2 2 7l10 5 10-5-10-5ZM2 12l10 5 10-5M2 17l10 5 10-5',
      cost: 'M6 4l6 7 6-7M6 11h12M6 15h12m-6-4v9',
      requests: 'M3 8h17l-4-4m5 12H4l4 4',
      peak: 'm3 18 7-11 4 6 3-4 5 9H3ZM10 7V2h6l-1.5 2L16 6h-6',
      empty: 'M4 4h16v16H4zM8 9h8M8 14h4'
    };
    const node = svgNode('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true });
    node.append(svgNode('path', { d: paths[name] }));
    return node;
  }

  // Calendar arithmetic uses whole UTC days so date boundaries never shift with browser timezone.
  function dayIndex(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return null;
    const t = Date.parse(value + 'T00:00:00Z') / DAY;
    return Number.isInteger(t) && dateString(t) === value ? t : null;
  }
  function amount(value) {
    if (typeof value === 'string' && value.trim()) value = Number(value);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  function prepare(source) {
    const rows = [];
    for (const row of source) {
      const day = dayIndex(row?.day);
      const tokens = amount(row?.tokens), requests = amount(row?.requests), cost = amount(row?.cost);
      if (day == null || !Number.isSafeInteger(tokens) || !Number.isSafeInteger(requests) || cost == null) continue;
      rows.push({ day, tokens, requests, cost, person: clean(row.person, '未标注人员'), model: clean(row.model, '未标注模型') });
    }
    return rows.sort((a, b) => a.day - b.day);
  }
  const zero = () => ({ tokens: 0, requests: 0, cost: 0, correction: 0 });
  function add(to, row) {
    to.tokens += row.tokens;
    to.requests += row.requests;
    const next = row.cost - to.correction;
    const sum = to.cost + next;
    to.correction = (sum - to.cost) - next;
    to.cost = sum;
  }
  function summary(rows) {
    const stats = { total: zero(), day: new Map(), person: new Map(), model: new Map() };
    for (const row of rows) {
      add(stats.total, row);
      for (const field of ['day', 'person', 'model']) {
        const group = stats[field];
        if (!group.has(row[field])) group.set(row[field], zero());
        add(group.get(row[field]), row);
      }
    }
    return stats;
  }
  function peak(days, field) {
    let top = null, value = 0;
    for (const [day, entry] of days) {
      if (entry[field] > value) {
        top = day;
        value = entry[field];
      }
    }
    return { day: top, value };
  }
  function currency(n) {
    if (n > 0 && n < 0.01) return n < 0.000001 ? '<¥0.000001' : '¥' + Number(n.toFixed(6));
    return '¥' + money.format(n);
  }
  const readable = (field, n) => field === 'cost' ? currency(n) : number.format(n);
  const abbreviated = n => n >= 10000 ? compact.format(n) : number.format(n);

  function exportRows(name, rows, start, end, estimated) {
    function quote(cell) {
      let text = String(cell);
      // Prevent spreadsheets interpreting names as formulas. Double quotes keep commas and line breaks intact.
      if (/^[\s\u0000-\u001f]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    }
    const lines = [['项目', '日期', '人员', '模型', 'Token', estimated ? '预估费用（元）' : '费用（元）', '请求数']];
    for (const r of rows) lines.push([name, dateString(r.day), r.person, r.model, r.tokens, r.cost, r.requests]);
    const file = new Blob(['\ufeff', lines.map(line => line.map(quote).join(',')).join('\r\n') + '\r\n'],
      { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = el('a');
    link.href = url;
    link.download = '项目复盘_' + dateString(start) + '_' + dateString(end) + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function switcher(title, options, active, change) {
    const box = el('div', 'switch');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', title);
    const choices = Object.entries(options).map(([key, label]) => {
      const b = button(label, 'choice', () => { select(key); change(key); });
      box.append(b);
      return [key, b];
    });
    function select(value) {
      for (const [key, b] of choices) b.setAttribute('aria-pressed', String(value === key));
    }
    select(active);
    return { box, select };
  }

  // Local contour lines are decorative, separate from the usage sparklines.
  function contours() {
    const svg = svgNode('svg', { viewBox: '0 0 1000 160', class: 'pcr-waves', preserveAspectRatio: 'none',
      fill: 'none', stroke: 'currentColor', 'stroke-width': .8, 'aria-hidden': true });
    for (let i = 0; i < 23; i++) {
      const a = i * 3;
      const d = 'M-10 ' + (65 + a) + ' C250 ' + (260 - a) + ' 345 ' + (-110 + a * 2.2) +
        ' 540 ' + (70 + a * 1.1) + ' S790 ' + (172 - a * 2.9) + ' 1020 ' + (10 + a);
      svg.append(svgNode('path', { d, 'vector-effect': 'non-scaling-stroke' }));
    }
    return svg;
  }

  // Isometric plates and orbit lines are drawn locally. All coordinates and colors are fixed.
  function artwork() {
    const box = el('div', 'art');
    const art = svgNode('svg', { viewBox: '0 0 400 154', 'aria-hidden': true });
    for (const tilt of [-10, 11]) {
      art.append(svgNode('ellipse', { cx: 196, cy: 76, rx: 181, ry: 42, fill: 'none',
        stroke: '#459ed6', opacity: 0.38, 'stroke-dasharray': tilt < 0 ? '5 4' : 'none', transform: 'rotate(' + tilt + ' 196 76)' }));
    }
    function prism(x, y, scale, colors) {
      const group = svgNode('g', { transform: 'translate(' + x + ' ' + y + ') scale(' + scale + ')' });
      const faces = ['M-70 0 0-32 70 0 0 32Z', 'M-70 0 0 32 0 44-70 12Z', 'M70 0 0 32 0 44 70 12Z'];
      faces.forEach((d, i) => group.append(svgNode('path', {
        d, fill: colors[i], stroke: '#fff', 'stroke-opacity': 0.8, 'stroke-width': 1.4, 'stroke-linejoin': 'round'
      })));
      art.append(group);
    }
    const ice = ['#abe8ff','#65b9f3','#3d94dd'], mint = ['#63f0de','#17c6ac','#069b9c'];
    prism(195, 95, 1.08, ice);
    prism(195, 73, 1.03, mint);
    prism(195, 49, 1, ['#4399fc','#246de0','#1145bc']);
    art.append(svgNode('path', { d: 'M151 49 195 29 239 49 195 69Z M171 49 195 38 219 49 195 60Z',
      stroke: 'white', 'stroke-width': 1.5, fill: '#ffffff40' }));
    prism(77, 88, .26, mint);
    prism(291, 37, .21, ice);
    prism(328, 96, .34, ice);
    for (const [cx, cy, r] of [[43, 43, 3], [101, 112, 5], [254, 119, 3], [362, 60, 4]]) {
      art.append(svgNode('circle', { cx, cy, r, fill: '#2cb4b1', stroke: '#fff', 'stroke-width': 1.5 }));
    }
    box.append(art);
    return box;
  }

  function spark(days, start, end, key) {
    const field = key === 'peak' ? 'tokens' : key;
    const length = end - start + 1;
    const series = Array(Math.min(17, length)).fill(0);
    for (const [day, entry] of days) {
      const k = Math.floor((day - start) * series.length / length);
      series[k] = Math.max(series[k], entry[field]);
    }
    const high = Math.max(...series) || 1;
    const svg = svgNode('svg', { class: 'pcr-spark', viewBox: '0 0 92 34', 'aria-hidden': true });
    if (key === 'peak') {
      const w = 92 / series.length;
      series.forEach((value, i) => {
        const h = value * 29 / high;
        svg.append(svgNode('rect', { x: i * w + w / 2 - 2, y: 32 - h, width: 4, height: h,
          rx: 2, fill: 'currentColor', opacity: value === high ? 1 : .32 }));
      });
    } else {
      const points = series.map((v, i) => (2 + i * 88 / (series.length - 1)) + ',' + (31 - v * 27 / high)).join(' ');
      svg.append(svgNode('polygon', { points: '2,34 ' + points + ' 90,34', fill: 'currentColor', opacity: .18 }),
        svgNode('polyline', { points, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linejoin': 'round' }));
    }
    return svg;
  }

  function showMetrics(stats, start, end, estimated) {
    const length = end - start + 1;
    const grid = el('div', 'metrics'), { tokens, cost, requests } = stats.total;
    const top = peak(stats.day, 'tokens');
    const cards = [
      ['tokens', '累计 Token', abbreviated(tokens), number.format(tokens) + ' Token', '共 ' + stats.person.size + ' 人参与'],
      ['cost', estimated ? '累计费用（预估）' : '累计费用', currency(cost), currency(cost), '日均 ' + currency(cost / length)],
      ['requests', '总请求数', number.format(requests), number.format(requests), stats.model.size + ' 个模型'],
      ['peak', 'Token 峰值日', top.day == null ? '—' : dateString(top.day), '', number.format(top.value) + ' Token']
    ];
    for (const [key, label, value, exact, subtitle] of cards) {
      const card = el('div', 'metric');
      const head = el('div', 'metric-title'), mark = el('span', 'metric-mark');
      mark.append(icon(key));
      head.append(mark, el('span', 'metric-name', label));
      if (length > 1) head.append(spark(stats.day, start, end, key));
      const amount = el('strong', 'amount', value);
      if (exact) amount.title = exact;
      if (value.length > 11) amount.classList.add('pcr-long');
      const note = key === 'tokens' && tokens >= 10000 ? exact : subtitle;
      if (key === 'tokens') card.append(contours());
      card.append(head, amount, el('div', 'note', note));
      grid.append(card);
    }
    return grid;
  }

  function sectionTitle(symbol, title) {
    const heading = el('h3', 'heading', title);
    heading.prepend(icon(symbol));
    return heading;
  }

  function trend(days, start, end, field, total) {
    const top = peak(days, field);
    const range = end - start;
    const chart = el('div', 'chart');
    const readout = el('div', 'readout'), selected = el('div', 'selected');
    const average = total / (range + 1);
    readout.append(selected);
    if (range && average > 0) {
      const formatted = field === 'cost' ? currency(average)
        : average >= 10000 ? abbreviated(average) : average < .01 ? '<0.01' : meanNumber.format(average);
      readout.append(el('span', 'average', '日均 ' + formatted));
    }
    const plot = el('div', 'plot');
    const graph = svgNode('svg', { viewBox: '0 0 1000 200', preserveAspectRatio: 'none', 'aria-hidden': true });
    const value = day => days.get(day)?.[field] || 0;
    const x = day => range ? (day - start) / range : 0.5;
    const step = Math.pow(10, Math.floor(Math.log10((top.value || 1) / 4)));
    const half = Math.max(field === 'cost' ? 0.000001 : 1, Math.ceil((top.value || 1) / 2 / step) * step);
    const y = day => 1 - value(day) / (2 * half);
    const axis = n => (field === 'cost' ? '¥' : '') + (n < 1 ? Number(n.toFixed(6)) : compact.format(n));
    for (let i = 0; i <= 2; i++) {
      const line = el('div', 'gridline');
      line.style.top = i * 50 + '%';
      line.append(el('span', '', axis((2 - i) * half)));
      plot.append(line);
    }
    const mean = el('span', 'mean');
    mean.style.top = (1 - average / (2 * half)) * 100 + '%';
    if (range && average > 0) plot.append(mean);
    // Only the two edges of a gap are needed to show every missing day as zero.
    const dates = new Set([start, end]);
    for (const day of days.keys()) {
      dates.add(day);
      if (day > start) dates.add(day - 1);
      if (day < end) dates.add(day + 1);
    }
    const points = Array.from(dates).sort((a, b) => a - b).map(day =>
      (1000 * x(day)).toFixed(3) + ',' + (200 * y(day)).toFixed(3)).join(' ');
    if (range) {
      graph.append(svgNode('polygon', { points: '0,200 ' + points + ' 1000,200', fill: 'currentColor', opacity: 0.21 }));
      graph.append(svgNode('polyline', { points, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5,
        'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }));
    } else {
      graph.append(svgNode('rect', { x: 483, y: y(start) * 200, width: 34, height: (1 - y(start)) * 200,
        fill: 'currentColor', opacity: 0.35 }));
    }
    plot.append(graph);
    if (range > 0 && range <= 21) {
      for (const day of days.keys()) {
        const point = el('span', 'point');
        point.style.left = x(day) * 100 + '%';
        point.style.top = y(day) * 100 + '%';
        plot.append(point);
      }
    }
    const ticks = Math.min(4, range);
    const long = range > 365;
    for (let i = 0; i <= ticks; i++) {
      const date = start + (ticks ? Math.round(i * range / ticks) : 0);
      const label = el('span', 'tick', dateString(date).slice(long ? 2 : 5).replace(/-/g, '/'));
      label.style.left = x(date) * 100 + '%';
      if (!i && ticks) label.classList.add('pcr-first');
      else if (i === ticks && ticks) label.classList.add('pcr-last');
      else if (ticks && (i !== 2 || ticks !== 4)) label.classList.add('pcr-minor');
      plot.append(label);
    }
    const guide = el('span', 'guide'), dot = el('span', 'dot');
    plot.append(guide, dot);
    const slider = el('input', 'slider');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(range);
    slider.setAttribute('aria-label', labels[field] + '每日趋势，按方向键查看日期');
    if (!range) slider.disabled = true;
    function point(day) {
      const left = x(day) * 100 + '%';
      dot.style.left = guide.style.left = left;
      dot.style.top = y(day) * 100 + '%';
      slider.value = String(day - start);
      const text = readable(field, value(day)) + (field === 'tokens' ? ' Token' : field === 'requests' ? ' 次' : '');
      const tag = day === top.day ? '峰值' : days.has(day) ? '当日' : '无记录';
      selected.replaceChildren(el('span', 'date-label', dateString(day)), el('span', 'badge', tag), el('strong', '', text));
      slider.setAttribute('aria-valuetext', dateString(day) + ' ' + text);
    }
    slider.addEventListener('input', () => point(start + Number(slider.value)));
    slider.addEventListener('pointermove', e => {
      if (e.pointerType !== 'mouse') return;
      const rect = plot.getBoundingClientRect();
      if (rect.width > 0) point(start + Math.round(range * Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))));
    });
    plot.append(slider);
    point(top.day ?? start);
    chart.dataset.metric = field;
    chart.append(readout, plot);
    return chart;
  }

  // The chart groups the tail; the two tables and CSV always keep all entries.
  function distribution(group, field, total) {
    const layout = el('div', 'distribution');
    if (!total) {
      layout.append(el('span', 'zero-share', '本期' + labels[field] + '为零，暂无占比'));
      return layout;
    }
    const parts = Array.from(group, ([name, record]) => ({ name, value: record[field] }))
      .filter(item => item.value > 0)
      .sort((a, b) => b.value - a.value || collator.compare(a.name, b.name));
    if (parts.length > 5) {
      const rest = parts.splice(4);
      parts.push({ name: '其他（' + rest.length + '）', value: rest.reduce((sum, item) => sum + item.value, 0) });
    }
    const palette = ['#196be5', '#0ab99e', '#8064ec', '#2db6e9', '#e69b39'];
    const ring = el('div', 'ring'), legend = el('div', 'legend');
    const svg = svgNode('svg', { viewBox: '0 0 120 120', 'aria-hidden': true, fill: 'none' });
    const center = el('div', 'center');
    center.setAttribute('aria-live', 'polite');
    const slices = [], controls = [];
    function select(index) {
      const item = parts[index];
      center.replaceChildren(el('span', 'ring-name', item.name), el('strong', '', item.percent));
      center.title = item.name + ' · ' + readable(field, item.value);
      controls.forEach((control, i) => {
        const active = i === index;
        control.setAttribute('aria-pressed', String(active));
        slices[i].setAttribute('stroke-width', active ? 17 : 12);
      });
    }
    let offset = 0;
    parts.forEach((part, i) => {
      const amount = part.value / total * 100;
      part.percent = amount < .05 ? '<0.1%' : amount.toFixed(1) + '%';
      const gap = parts.length === 1 ? 0 : Math.min(.75, amount * .18);
      const arc = svgNode('circle', { cx: 60, cy: 60, r: 48, pathLength: 100,
        stroke: palette[i], 'stroke-dasharray': (amount - gap) + ' 100',
        transform: 'rotate(' + (-90 + 3.6 * (offset + gap / 2)) + ' 60 60)' });
      offset += amount;
      arc.addEventListener('click', () => select(i));
      slices.push(arc);
      svg.append(arc);
      const control = button('', 'legend-item', () => select(i));
      control.style.setProperty('--pcr-slice', palette[i]);
      control.title = part.name + ' · ' + readable(field, part.value) + ' · ' + part.percent;
      control.append(el('span', 'legend-name', part.name), el('span', 'legend-value', readable(field, part.value)),
        el('strong', '', part.percent));
      controls.push(control);
      legend.append(control);
    });
    select(0);
    ring.append(svg, center);
    layout.append(ring, legend);
    return layout;
  }

  function details(kind, group, total, sort, estimated) {
    const title = kind === 'person' ? '人员' : '模型';
    const panel = el('section', 'panel');
    const heading = sectionTitle(kind, title + '明细');
    heading.append(el('span', 'count', group.size));
    const scroller = el('div', 'table-box');
    const table = el('table', 'table');
    table.setAttribute('aria-label', title + '明细');
    const head = table.createTHead().insertRow(), body = table.createTBody();
    const fields = { name: title, tokens: 'Token', cost: estimated ? '预估费用' : '费用', requests: '请求数' };
    const headers = new Map();
    for (const [key, label] of Object.entries(fields)) {
      const th = el('th');
      th.scope = 'col';
      const control = button(label, 'order', () => {
        sort.desc = sort.key === key ? !sort.desc : key !== 'name';
        sort.key = key;
        repaint();
      });
      control.title = '按' + label + '排序';
      th.append(control);
      headers.set(key, th);
      head.append(th);
    }

    function repaint() {
      for (const [key, th] of headers) {
        if (sort.key === key) th.setAttribute('aria-sort', sort.desc ? 'descending' : 'ascending');
        else th.removeAttribute('aria-sort');
      }
      const entries = Array.from(group).sort(([a, x], [b, y]) => {
        const cmp = sort.key === 'name' ? collator.compare(a, b) : x[sort.key] - y[sort.key];
        return (sort.desc ? -cmp : cmp) || collator.compare(a, b);
      });
      const fragment = document.createDocumentFragment();
      for (const [index, [name, record]] of entries.entries()) {
        const row = el('tr');
        const label = el('th', 'name', name);
        label.scope = 'row';
        const identity = el('div', 'row-identity');
        const rank = el('span', 'rank', String(index + 1).padStart(2, '0'));
        rank.setAttribute('aria-hidden', 'true');
        identity.append(rank, el('span', 'row-name', name));
        label.replaceChildren(identity);
        const share = total.tokens ? record.tokens / total.tokens * 100 : 0;
        const meter = el('span', 'track'), bar = el('span', 'bar');
        bar.style.width = share + '%';
        meter.append(bar);
        const cell = el('td', 'volume', number.format(record.tokens));
        const portion = el('span', 'portion', share.toFixed(1) + '%');
        cell.append(portion, meter);
        cell.title = 'Token 占比 ' + share.toFixed(1) + '%';
        const cost = el('td', '', currency(record.cost)), requests = el('td', '', number.format(record.requests));
        cell.dataset.label = fields.tokens;
        cost.dataset.label = fields.cost;
        requests.dataset.label = fields.requests;
        row.append(label, cell, cost, requests);
        fragment.append(row);
      }
      body.replaceChildren(fragment);
    }
    repaint();
    scroller.append(table);
    panel.append(heading, scroller);
    return panel;
  }

  function renderRetro(container, data) {
    if (!container || typeof container.replaceChildren !== 'function') throw new TypeError('请传入复盘模块的容器元素');
    const source = Array.isArray(data?.rows) ? data.rows : [];
    const name = clean(data?.name, '未命名项目');
    const estimated = !!data?.estimated;
    const rows = prepare(source);
    const first = dayIndex(data?.start) ?? rows[0]?.day ?? dayIndex(data?.end);
    const last = dayIndex(data?.end) ?? rows[rows.length - 1]?.day ?? first;
    const bounded = first != null && last != null && first <= last;
    const root = el('section');
    root.className = 'team-retro';
    root.setAttribute('aria-label', '项目复盘');
    const banner = el('div', 'banner'), top = el('div', 'top');
    const heading = el('div', 'identity'), brand = el('span', 'brand'), text = el('div', 'project');
    const meta = el('div', 'meta');
    const logo = el('img');
    logo.src = 'mark.svg';
    logo.width = 40;
    logo.height = 40;
    logo.alt = '';
    brand.append(logo);
    meta.append(el('span', 'eyebrow', '项目复盘'));
    if (estimated) meta.append(el('span', 'badge', '费用为预估值'));
    text.append(meta, el('h2', 'title', name));
    heading.append(brand, text);
    const actions = el('div', 'actions');
    const updated = clean(data?.updated, '');
    if (updated) actions.append(el('span', 'note', '更新于 ' + updated));
    const download = button('导出 CSV', 'download', () => {
      if (!download.disabled) exportRows(name, view, start, end, estimated);
    });
    download.prepend(icon('save'));
    actions.append(download);
    top.append(heading, actions);
    const filters = el('div', 'filters'), form = el('div', 'dates');
    const period = el('span', 'period'), status = el('div', 'status');
    period.setAttribute('aria-live', 'polite');
    status.setAttribute('role', 'alert');
    const content = el('div', 'body');
    let start = first, end = last, view = [], field = 'tokens', breakdown = 'model';
    const sorting = { person: { key: 'tokens', desc: true }, model: { key: 'tokens', desc: true } };
    const selector = switcher('复盘周期', { full: '完整周期', custom: '自选日期' }, 'full', mode => {
      form.hidden = mode === 'full';
      if (form.hidden) {
        start = first;
        end = last;
        refresh();
      } else {
        validate();
      }
    });
    function dateControl(label, day) {
      const input = el('input', 'date');
      input.type = 'date';
      input.setAttribute('aria-label', label);
      if (bounded) {
        input.min = dateString(first);
        input.max = dateString(last);
        input.value = dateString(day);
      }
      input.addEventListener('change', validate);
      return input;
    }
    const from = dateControl('开始日期', first), to = dateControl('结束日期', last);
    form.append(from, el('span', '', '至'), to);
    form.hidden = true;
    function validate() {
      const a = dayIndex(from.value), b = dayIndex(to.value);
      let error = '';
      if (a == null || b == null) error = '请选择完整的起止日期';
      else if (a > b) error = '开始日期不能晚于结束日期';
      else if (a < first || b > last) error = '请选择项目周期内的日期';
      for (const input of [from, to]) input.setAttribute('aria-invalid', String(!!error));
      status.textContent = error;
      if (error) {
        download.disabled = true;
        content.hidden = true;
        period.textContent = '项目周期 ' + dateString(first) + ' 至 ' + dateString(last);
        return;
      }
      start = a;
      end = b;
      refresh();
    }

    function refresh() {
      content.hidden = false;
      status.textContent = first != null && first > last ? '项目起止日期有误' : '';
      if (!status.textContent && source.length > rows.length) {
        status.textContent = '已略过 ' + (source.length - rows.length) + ' 条日期或用量无效的记录';
      }
      view = bounded ? rows.filter(r => r.day >= start && r.day <= end) : [];
      period.textContent = bounded ? dateString(start) + ' 至 ' + dateString(end) + ' · ' + (end - start + 1) + ' 天' : '';
      download.disabled = !view.length;
      if (!view.length) {
        const empty = el('div', 'empty');
        empty.append(icon('empty'), el('strong', '', '暂无用量记录'));
        if (bounded && (start !== first || end !== last)) {
          empty.append(button('查看完整周期', 'reset', () => {
            selector.select('full');
            form.hidden = true;
            start = first;
            end = last;
            refresh();
          }));
        }
        content.replaceChildren(empty);
        return;
      }
      const stats = summary(view);
      const analysis = el('div', 'analysis');
      const panel = el('section', 'panel'), head = el('div', 'trend-head'), chart = el('div', 'graph');
      const side = el('section', 'panel'), sideHead = el('div', 'trend-head'), split = el('div', 'split');
      const sideTitle = sectionTitle('distribution', '');
      const caption = el('span');
      sideTitle.append(caption);
      function updateSplit() {
        caption.textContent = labels[field] + ' 占比';
        split.replaceChildren(distribution(stats[breakdown], field, stats.total[field]));
      }
      const dimensions = switcher('占比维度', { model: '模型', person: '人员' }, breakdown, key => {
        breakdown = key;
        updateSplit();
      });
      sideHead.append(sideTitle, dimensions.box);
      side.append(sideHead, split);
      function updateGraphs() {
        chart.replaceChildren(trend(stats.day, start, end, field, stats.total[field]));
        updateSplit();
      }
      const switches = switcher('趋势指标', labels, field, key => {
        field = key;
        updateGraphs();
      });
      head.append(sectionTitle('trend', '每日趋势'), switches.box);
      updateGraphs();
      panel.append(head, chart);
      analysis.append(panel, side);
      const tables = el('div', 'details');
      for (const key of ['person', 'model']) {
        tables.append(details(key, stats[key], stats.total, sorting[key], estimated));
      }
      content.replaceChildren(showMetrics(stats, start, end, estimated), analysis, tables);
    }
    filters.append(selector.box, form, period);
    filters.hidden = !bounded;
    banner.append(contours(), artwork(), top, filters, status);
    root.append(banner, content);
    refresh();
    container.replaceChildren(root);
  }

  window.renderRetro = renderRetro;
})();
