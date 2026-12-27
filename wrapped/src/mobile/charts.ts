import { refreshDetail } from './motion.js';
import type {
  IWrappedStoryPayload, IMonthlyTimelinePoint, IGalaxyNode, IHourlyClockBin,
} from '../types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const hourText = (h: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(h) + 'h';
const countText = (n: number) => new Intl.NumberFormat('en-US').format(n);
const monthText = (key: string, long = false) => {
  const [year, month] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { month: long ? 'long' : 'short', ...(long ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(new Date(Date.UTC(year!, month! - 1, 1)));
};
const clockText = (hour: number) => String(hour).padStart(2, '0') + ':00';
const clamp = (number: number, min: number, max: number) => Math.max(min, Math.min(max, number));
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text !== undefined) item.textContent = text;
  return item;
}
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, label?: string): SVGElementTagNameMap[K] {
  const item = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) item.setAttribute(name, String(value));
  if (label !== undefined) item.textContent = label;
  return item;
}
function btn(text: string, cls = 'st-choice'): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  return b;
}
function chartBase(container: HTMLElement, type: string): HTMLElement {
  const root = el('div', 'st-chart st-chart--' + type);
  container.replaceChildren(root);
  return root;
}
function setPressed(button: HTMLElement | SVGElement, active: boolean) {
  button.setAttribute('aria-pressed', String(active));
  button.classList.toggle('is-active', active);
}
function statRow(label: string, value: string): HTMLElement {
  const row = el('div', 'st-stat');
  row.append(el('span', 'st-stat-label', label), el('strong', 'st-stat-value', value));
  return row;
}
function smallHeading(text: string) { return el('h4', 'st-chart-caption', text); }
function listEmpty(text: string) { return el('p', 'st-chart-hint', text); }
function makeSelect(label: string): { wrap: HTMLElement; select: HTMLSelectElement } {
  const wrap = el('label', 'st-chart-select');
  const select = el('select');
  wrap.append(el('span', '', label), select);
  return { wrap, select };
}
function setOptions(select: HTMLSelectElement, options: Array<{label:string; value:string}>, current: string) {
  select.replaceChildren(...options.map(({ value, label }) => {
    const option = el('option', '', label);
    option.value = value;
    return option;
  }));
  select.value = current;
}

/** Tap or drag a month; every view remains usable with standard buttons / keyboard. */
export function mountEraExplorer(container: HTMLElement, story: IWrappedStoryPayload): void {
  const root = chartBase(container, 'era');
  const timeline = story.eras.monthlyTimeline.slice().sort((a, b) => a.monthKey.localeCompare(b.monthKey));
  const eras = story.eras.detectedEras.slice().sort((a, b) => a.index - b.index);
  if (!timeline.length) {
    root.append(listEmpty('There are no recorded months to explore yet.'));
    return;
  }

  const eraChoices = el('div', 'st-choice-strip');
  eraChoices.setAttribute('role', 'group');
  eraChoices.setAttribute('aria-label', 'Choose a listening era');
  const toolbar = el('div', 'st-chart-toolbar');
  const eraTitle = el('strong', 'st-era-title');
  const yearInput = makeSelect('Year');
  toolbar.append(eraTitle, yearInput.wrap);
  const plot = el('div', 'st-month-plot');
  plot.setAttribute('role', 'group');
  plot.setAttribute('aria-label', 'Months. Touch or drag across the bars to explore.');
  const legend = el('div', 'st-chart-legend');
  const musicKey = el('span', 'st-legend-item', 'Music');
  musicKey.prepend(el('i', 'st-legend-swatch st-music-swatch'));
  const podcastKey = el('span', 'st-legend-item', 'Podcasts');
  podcastKey.prepend(el('i', 'st-legend-swatch st-podcast-swatch'));
  const gapKey = el('span', 'st-legend-item', 'Missing data');
  gapKey.prepend(el('i', 'st-legend-swatch st-gap-swatch'));
  legend.append(musicKey, podcastKey, gapKey);
  const detail = el('div', 'st-chart-detail');
  detail.setAttribute('aria-live', 'polite');
  const nav = el('div', 'st-month-nav');
  const prev = btn('←', 'st-chart-step');
  const next = btn('→', 'st-chart-step');
  prev.setAttribute('aria-label', 'Previous month');
  next.setAttribute('aria-label', 'Next month');
  const caption = el('span', 'st-month-caption');
  nav.append(prev, caption, next);

  root.append(eraChoices, toolbar, plot, legend, nav, detail);
  let selectedEra = -1; // all years available, including gaps between eras
  let selectedYear = timeline[timeline.length - 1]!.monthKey.slice(0,4);
  let selectedMonth = '';
  let visible: IMonthlyTimelinePoint[] = [];
  const monthButtons = new Map<string, HTMLButtonElement>();
  const eraButtons: HTMLButtonElement[] = [];
  const eraFilter = () => {
    const era = eras[selectedEra];
    return era ? timeline.filter(m => m.monthKey >= era.startMonth && m.monthKey <= era.endMonth) : timeline;
  };

  function updateMonth(key: string) {
    const point = visible.find(m => m.monthKey === key);
    if (!point || (selectedMonth === key && detail.childElementCount > 0)) return;
    selectedMonth = key;
    for (const [month, button] of monthButtons) setPressed(button, month === key);
    const i = visible.indexOf(point);
    prev.setAttribute('aria-disabled', String(i === 0));
    next.setAttribute('aria-disabled', String(i === visible.length - 1));
    caption.textContent = monthText(key, true);
    refreshDetail(detail);
    detail.replaceChildren();
    detail.classList.toggle('is-gap', point.isCoverageGap);
    if (point.isCoverageGap) {
      detail.append(el('span', 'st-detail-kicker', 'A gap in the archive'), el('h3', 'st-chart-hero', 'Unknown, not silent'), listEmpty('There are missing records for this month. It doesn’t mean you weren’t listening.'));
      if (point.musicHours + point.podcastHours <= 0) return;
      detail.append(listEmpty('Here’s what was recorded before or after that gap within this month.'));
    }
    detail.append(el('span', 'st-detail-kicker', point.isCoverageGap ? 'Recorded listening' : monthText(key, true)), el('h3', 'st-chart-hero', hourText(point.musicHours + point.podcastHours)));
    const metrics = el('div', 'st-stat-grid');
    metrics.append(statRow('Music', hourText(point.musicHours)), statRow('Podcasts', hourText(point.podcastHours)), statRow('Artists', countText(point.uniqueArtists)));
    detail.append(metrics, smallHeading('Artists on rotation'));
    if (!point.topArtists.length) {
      detail.append(listEmpty('No artist breakdown is available for this month.'));
    } else {
      const ranking = el('div', 'st-chart-ranking');
      point.topArtists.slice(0, 5).forEach((artist, index) => {
        const row = el('div', 'st-ranking-row');
        row.append(el('span', 'st-ranking-index', String(index + 1).padStart(2, '0')));
        const content = el('div', 'st-ranking-content');
        const labels = el('div', 'st-ranking-labels');
        labels.append(el('span', '', artist.artist), el('strong', '', hourText(artist.hours)));
        const track = el('div', 'st-ranking-track');
        const fill = el('div', 'st-ranking-fill');
        fill.style.width = clamp(artist.share * 100, 0, 100) + '%';
        track.append(fill);
        content.append(labels, track);
        row.append(content);
        ranking.append(row);
      });
      detail.append(ranking);
    }
  }
  function renderMonths() {
    const filtered = eraFilter();
    visible = filtered.filter(m => m.monthKey.startsWith(selectedYear));
    monthButtons.clear();
    selectedMonth = '';
    plot.replaceChildren();
    plot.style.gridTemplateColumns = 'repeat(' + Math.max(1, visible.length) + ', minmax(0, 1fr))';
    const maxHours = Math.max(1, ...visible.map(m => m.musicHours + m.podcastHours));
    for (const month of visible) {
      const button = btn('', 'st-month-button');
      button.dataset.month = month.monthKey;
      button.setAttribute('aria-label', monthText(month.monthKey, true) + (month.isCoverageGap ? ', coverage gap' : '') + ', ' + hourText(month.musicHours + month.podcastHours) + ' recorded');
      const bars = el('div', 'st-month-bars');
      const total = month.musicHours + month.podcastHours;
      if (total > 0) {
        const stack = el('div', 'st-month-stack');
        stack.style.height = Math.max(3, (total / maxHours) * 100) + '%';
        if (month.podcastHours > 0) {
          const part = el('div', 'st-month-podcast');
          part.style.height = month.podcastHours / total * 100 + '%';
          stack.append(part);
        }
        if (month.musicHours > 0) {
          const part = el('div', 'st-month-music');
          part.style.height = month.musicHours / total * 100 + '%';
          stack.append(part);
        }
        bars.append(stack);
      } else {
        bars.append(el('div', 'st-month-zero'));
      }
      if (month.isCoverageGap) bars.append(el('div', 'st-month-gap'));
      button.append(bars, el('span', 'st-month-label', monthText(month.monthKey)));
      button.addEventListener('click', () => updateMonth(month.monthKey));
      plot.append(button);
      monthButtons.set(month.monthKey, button);
    }
    // Lead with the most listened-to recorded month, rather than a silent/gap month.
    const sorted = visible.slice().sort((a, b) => Number(a.isCoverageGap) - Number(b.isCoverageGap) || (b.musicHours + b.podcastHours) - (a.musicHours + a.podcastHours));
    if (sorted[0]) updateMonth(sorted[0].monthKey);
    else detail.replaceChildren(listEmpty('No months are available for this period.'));
  }
  function renderEra(index: number) {
    selectedEra = index;
    const filtered = eraFilter();
    const years = [...new Set(filtered.map(m => m.monthKey.slice(0,4)))];
    if (!years.includes(selectedYear)) selectedYear = years[years.length - 1] ?? '';
    eraButtons.forEach((b, i) => setPressed(b, i - 1 === selectedEra));
    const era = eras[index];
    eraTitle.textContent = era ? era.title : 'Your whole timeline';
    setOptions(yearInput.select, years.map(year => ({label:year, value:year})), selectedYear);
    yearInput.select.disabled = years.length < 2;
    renderMonths();
  }
  const all = btn('All years');
  all.addEventListener('click', () => renderEra(-1));
  eraChoices.append(all);
  eraButtons.push(all);
  eras.forEach((era, index) => {
    const b = btn('Era ' + era.index);
    b.setAttribute('aria-label', 'Era ' + era.index + ': ' + era.title + ', ' + monthText(era.startMonth, true) + ' to ' + monthText(era.endMonth, true));
    b.addEventListener('click', () => renderEra(index));
    eraChoices.append(b);
    eraButtons.push(b);
  });
  yearInput.select.addEventListener('change', () => {
    selectedYear = yearInput.select.value;
    renderMonths();
  });
  prev.addEventListener('click', () => {
    const i = visible.findIndex(m => m.monthKey === selectedMonth);
    if (i > 0) updateMonth(visible[i - 1]!.monthKey);
  });
  next.addEventListener('click', () => {
    const i = visible.findIndex(m => m.monthKey === selectedMonth);
    if (i + 1 < visible.length) updateMonth(visible[i + 1]!.monthKey);
  });
  // Do not suppress vertical page scrolling; horizontal scrubbing works over all bars.
  plot.addEventListener('pointermove', event => {
    if (event.buttons !== 1 || !visible.length) return;
    const rect = plot.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom) return;
    const index = clamp(Math.floor((event.clientX - rect.left) / rect.width * visible.length), 0, visible.length - 1);
    updateMonth(visible[index]!.monthKey);
  });
  renderEra(-1);
}

const GALAXY_COLORS = ['#B9FF89', '#B79BFF', '#FFBE85', '#88DBFF', '#FF91CB', '#F9E98D'];
type GalaxyPosition = { node: IGalaxyNode; x: number; y: number; r: number };

function galaxyPositions(nodes: IGalaxyNode[]): GalaxyPosition[] {
  if (!nodes.length) return [];
  const max = Math.max(1, ...nodes.map(node => node.hours));
  const size = (hours: number) => 19 + 23 * Math.sqrt(Math.max(0, hours) / max);
  return nodes.map((node, index) => {
    if (index === 0) return { node, x: 170, y: 150, r: size(node.hours) + 6 };
    const a = (index - 1) / Math.max(1, nodes.length - 1) * Math.PI * 2 - Math.PI / 2;
    return { node, x: 170 + Math.cos(a) * 112, y: 150 + Math.sin(a) * 106, r: Math.min(32, size(node.hours)) };
  });
}
function svgKeyboardAction(item: SVGElement, activate: () => void) {
  item.setAttribute('role', 'button');
  item.setAttribute('tabindex', '0');
  item.addEventListener('click', activate);
  item.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    activate();
  });
}
function trimLabel(name: string, max = 15) {
  const chars = Array.from(name);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : name;
}

/** Listening constellation: real session links, persistent detail, explicit group switcher. */
export function mountTasteGalaxy(container: HTMLElement, story: IWrappedStoryPayload): void {
  const root = chartBase(container, 'galaxy');
  const { nodes, clusters, edges } = story.galaxy;
  if (!nodes.length || !clusters.length) {
    root.append(listEmpty('Not enough listening sessions to reveal an artist group yet.'));
    return;
  }
  const groupChoice = makeSelect('Explore a group');
  groupChoice.wrap.classList.add('st-chart-select--full');
  const artistChoice = makeSelect('Choose an artist');
  artistChoice.wrap.classList.add('st-chart-select--full');
  const clusterIntro = el('div', 'st-galaxy-intro');
  const frame = el('div', 'st-galaxy-frame');
  const detail = el('div', 'st-chart-detail');
  detail.setAttribute('aria-live', 'polite');
  detail.tabIndex = -1;
  const hint = listEmpty('Tap a planet: brighter lines are links to that artist. Bigger planets mean more listening time. Only the largest planets in this group are shown; the selector includes every artist.');
  root.append(groupChoice.wrap, clusterIntro, frame, artistChoice.wrap, hint, detail);
  let activeCluster = clusters.slice().sort((a, b) => b.totalHours - a.totalHours)[0]!.id;
  let activeArtist = '';
  let groupNodes: IGalaxyNode[] = [];
  let chartNodes: SVGElement[] = [];
  let chartEdges: Array<{line: SVGLineElement; source: string; target: string; weight: number}> = [];
  let shownIds: string[] = [];
  const nodeByArtist = new Map(nodes.map(node => [node.artist, node]));
  setOptions(groupChoice.select, clusters.map(cluster => ({
    value: String(cluster.id),
    label: cluster.anchorArtists.slice(0, 2).join(' / ') || cluster.label,
  })), String(activeCluster));

  function renderGraph() {
    const visible = groupNodes.slice(0,8);
    if (!visible.some(n => n.id === activeArtist)) {
      const node = groupNodes.find(n => n.id === activeArtist);
      if (node) visible.splice(Math.min(7, visible.length), 1, node);
    }
    shownIds = visible.map(node => node.id);
    const positions = galaxyPositions(visible);
    const byId = new Map(positions.map(p => [p.node.id, p]));
    const byArtist = new Map(positions.map(p => [p.node.artist, p]));
    const drawing = svg('svg', { viewBox:'0 0 340 315', class:'st-galaxy-svg', role:'group', 'aria-label':'Artist constellation. Touch and keyboard-select its planets.' });
    const color = GALAXY_COLORS[clusters.findIndex(c => c.id === activeCluster) % GALAXY_COLORS.length]!;
    drawing.style.setProperty('--st-galaxy-color', color);
    [58, 86, 112].forEach(r => drawing.append(svg('circle', { cx:170, cy:150, r, class:'st-galaxy-orbit' })));
    chartEdges = [];
    for (const edge of edges) {
      const from = byId.get(edge.source) ?? byArtist.get(edge.source);
      const to = byId.get(edge.target) ?? byArtist.get(edge.target);
      if (!from || !to) continue;
      const line = svg('line', {x1:from.x, y1:from.y, x2:to.x, y2:to.y, class:'st-galaxy-link', 'stroke-width':1 + 2 * clamp(edge.weight,0,1)});
      drawing.append(line);
      chartEdges.push({line, source:from.node.id, target:to.node.id, weight:edge.weight});
    }
    chartNodes = positions.map(({node,x,y,r}) => {
      const group = svg('g', { class:'st-planet', 'data-artist':node.id, 'aria-label':node.artist + ', ' + hourText(node.hours) + ' listened' });
      const orbit = svg('circle', {cx:x,cy:y,r:r+5,class:'st-planet-outline'});
      const planet = svg('circle', {cx:x,cy:y,r,class:'st-planet-body'});
      const hit = svg('circle', {cx:x, cy:y, r:Math.max(r+4, 24), class:'st-planet-hit'});
      const number = svg('text', {x,y:y+4,'text-anchor':'middle',class:'st-planet-number'}, hourText(node.hours));
      const labelY = y > 260 ? y - r - 10 : y + r + 15;
      const label = svg('text', {x:clamp(x, 43, 297), y:labelY,'text-anchor':'middle',class:'st-planet-label', direction:'auto'}, trimLabel(node.artist));
      group.append(orbit,planet,number,label,hit);
      svgKeyboardAction(group, () => selectArtist(node.id));
      drawing.append(group);
      return group;
    });
    frame.replaceChildren(drawing);
  }
  function updateSelected() {
    for (const item of chartNodes) setPressed(item, item.getAttribute('data-artist') === activeArtist);
    for (const edge of chartEdges) {
      edge.line.classList.toggle('is-active', edge.source === activeArtist || edge.target === activeArtist);
      edge.line.style.opacity = (edge.source === activeArtist || edge.target === activeArtist) ? String(.4 + .55 * clamp(edge.weight,0,1)) : '0.12';
    }
  }
  function selectArtist(id: string) {
    const node = nodes.find(item => item.id === id);
    if (!node) return;
    if (node.clusterId !== activeCluster) {
      selectCluster(node.clusterId, id);
      return;
    }
    activeArtist = id;
    artistChoice.select.value = id;
    if (!shownIds.includes(id)) renderGraph();
    updateSelected();
    refreshDetail(detail);
    detail.replaceChildren(el('span','st-detail-kicker','Artist spotlight'),el('h3','st-chart-hero st-artist-hero',node.artist));
    const stats = el('div','st-stat-grid');
    stats.append(statRow('On rotation', hourText(node.hours)), statRow('Peak year', node.peakYear || 'Unknown'), statRow('Peak hour',clockText(node.peakHourTehran)));
    detail.append(stats, smallHeading('Tracks you kept coming back to'));
    if (!node.topTracks.length) detail.append(listEmpty('No track breakdown for this artist.'));
    node.topTracks.slice(0,3).forEach(track => {
      const row = el('div', 'st-chart-list-row');
      row.append(el('span','',track.title),el('strong','',countText(track.plays) + (track.plays === 1 ? ' play' : ' plays')));
      detail.append(row);
    });
    detail.append(smallHeading('Artists heard in the same sessions'));
    if (!node.topNeighbors.length) detail.append(listEmpty('No strong session links found for this artist.'));
    node.topNeighbors.slice(0,5).forEach(neighbor => {
      const target = nodeByArtist.get(neighbor.artist);
      const row = target ? btn('', 'st-chart-list-row st-neighbor-button') : el('div','st-chart-list-row');
      row.append(el('span','',neighbor.artist),el('strong','',countText(neighbor.coSessions) + (neighbor.coSessions === 1 ? ' session' : ' sessions') + (target ? ' ↗' : '')));
      if (target) row.addEventListener('click', () => {
        // The neighbor button is in the content we're replacing.
        selectArtist(target.id);
        detail.focus({ preventScroll: true });
        detail.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      });
      detail.append(row);
    });
  }
  function selectCluster(id: number, artist?: string) {
    activeCluster = id;
    groupChoice.select.value = String(id);
    groupNodes = nodes.filter(n => n.clusterId === id).sort((a,b) => b.hours-a.hours || a.artist.localeCompare(b.artist));
    const cluster = clusters.find(c => c.id === id);
    clusterIntro.replaceChildren(el('strong','',cluster ? hourText(cluster.totalHours) : ''),el('span','',countText(groupNodes.length) + (groupNodes.length === 1 ? ' artist' : ' artists') + ' in this group'));
    activeArtist = artist && groupNodes.some(n => n.id === artist) ? artist : groupNodes[0]?.id ?? '';
    setOptions(artistChoice.select, groupNodes.map(n => ({value:n.id,label:n.artist})),activeArtist);
    artistChoice.select.disabled = groupNodes.length < 2;
    renderGraph();
    if (activeArtist) selectArtist(activeArtist);
    else detail.replaceChildren(listEmpty('No artists in this group.'));
  }
  groupChoice.select.addEventListener('change', () => selectCluster(Number(groupChoice.select.value)));
  artistChoice.select.addEventListener('change', () => selectArtist(artistChoice.select.value));
  selectCluster(activeCluster);
}

type ClockMode = 'music' | 'podcast';
// The payload ranks all 24 bins, even when the category was never played.
// Validate the supplied peak against recorded time, preserving a real 00:00.
export function clockPeak(story: IWrappedStoryPayload, mode: ClockMode): number | null {
  const music = mode === 'music';
  const peak = music ? story.clock.peakMusicHour : story.clock.peakPodcastHour;
  const plays = music ? story.integrity.totalMusicPlays : story.integrity.totalPodcastPlays;
  const bin = story.clock.hourlyBins.find(item => item.hour === peak);
  return plays > 0 && bin && (music ? bin.musicHours : bin.podcastHours) > 0 ? peak : null;
}
function polar(hour: number, radius: number) {
  const angle = hour / 24 * Math.PI * 2 - Math.PI / 2;
  return [160 + Math.cos(angle) * radius, 160 + Math.sin(angle) * radius] as const;
}
function radialSector(hour: number): string {
  const start = hour - .48, end = hour + .48;
  const [ax,ay] = polar(start,74), [bx,by] = polar(start,140);
  const [cx,cy] = polar(end,140), [dx,dy] = polar(end,74);
  return 'M '+ax+' '+ay+' L '+bx+' '+by+' A 140 140 0 0 1 '+cx+' '+cy+' L '+dx+' '+dy+' A 74 74 0 0 0 '+ax+' '+ay+' Z';
}

/** A touch-first 24 hour dial. Entire history grouped by local hour, not concurrent time. */
export function mountListeningClock(container: HTMLElement, story: IWrappedStoryPayload): void {
  const root = chartBase(container, 'clock');
  const bins = new Map(story.clock.hourlyBins.map(bin => [bin.hour, bin]));
  const peaks = { music: clockPeak(story, 'music'), podcast: clockPeak(story, 'podcast') };
  if (peaks.music === null && peaks.podcast === null) { root.append(listEmpty('No hourly listening records are available.')); return; }
  const controls = el('div','st-clock-switch');
  controls.setAttribute('role','group');
  controls.setAttribute('aria-label','Choose music or podcasts');
  const musicBtn = btn('Music');
  const podcastBtn = btn('Podcasts');
  musicBtn.disabled = peaks.music === null;
  podcastBtn.disabled = peaks.podcast === null;
  controls.append(musicBtn,podcastBtn);
  const frame = el('div','st-clock-frame');
  const dial = svg('svg', {viewBox:'0 0 320 320',class:'st-clock-svg',role:'group','aria-label':'24-hour listening clock in Tehran time'});
  const detail = el('div','st-chart-detail');
  detail.setAttribute('aria-live','polite');
  const sliderWrap = el('label','st-clock-slider');
  const sliderLabel = el('span','','Choose hour');
  const slider = el('input');
  slider.type='range'; slider.min='0'; slider.max='23'; slider.step='1';
  slider.setAttribute('aria-label','Choose hour of day in Tehran');
  sliderWrap.append(sliderLabel,slider);
  frame.append(dial);
  root.append(controls,frame,sliderWrap,listEmpty('Tap a segment or slide to a time of day. Taller lines = more recorded listening. All times are Tehran local time.'),detail);
  let mode: ClockMode = 'music';
  let renderedMode: ClockMode | undefined;
  let pointers: Array<{group: SVGGElement; bar: SVGLineElement; dot: SVGCircleElement}> = [];
  let centerTime: SVGTextElement;
  let centerHours: SVGTextElement;
  const hours = (bin: IHourlyClockBin | undefined) => !bin ? 0 : mode === 'music' ? bin.musicHours : bin.podcastHours;
  function renderDial() {
    dial.replaceChildren();
    dial.append(svg('circle',{cx:160,cy:160,r:68,class:'st-clock-center'}), svg('circle',{cx:160,cy:160,r:131,class:'st-clock-guide'}), svg('circle',{cx:160,cy:160,r:94,class:'st-clock-guide'}));
    for (const h of [0,6,12,18]) {
      const [x,y] = polar(h,151);
      dial.append(svg('text',{ x,y:y+4,'text-anchor':'middle',class:'st-clock-label'},String(h).padStart(2,'0')));
    }
    pointers = Array.from({length:24},(_,hour) => {
      const group = svg('g',{ class:'st-clock-hour', 'aria-label':clockText(hour), 'data-hour':hour });
      const [x1,y1] = polar(hour,82);
      const bar = svg('line',{ x1,y1,x2:x1,y2:y1,class:'st-clock-bar' });
      const [cx,cy] = polar(hour,136);
      const dot = svg('circle',{cx,cy,r:3,class:'st-clock-dot'});
      const sector = svg('path',{d:radialSector(hour),class:'st-clock-hit'});
      group.append(bar,dot,sector);
      svgKeyboardAction(group, () => selectHour(hour));
      dial.append(group);
      return {group,bar,dot};
    });
    centerTime = svg('text',{x:160,y:151,'text-anchor':'middle',class:'st-clock-time'});
    centerHours = svg('text',{x:160,y:177,'text-anchor':'middle',class:'st-clock-total'});
    dial.append(centerTime,centerHours,svg('text',{x:160,y:195,'text-anchor':'middle',class:'st-clock-city'},'TEHRAN'));
    renderedMode = undefined;
  }
  function selectHour(hour: number) {
    refreshDetail(detail);
    slider.value = String(hour);
    slider.setAttribute('aria-valuetext',clockText(hour) + ' Tehran');
    sliderLabel.textContent = 'Choose hour · ' + clockText(hour);
    const bin = bins.get(hour);
    const max = Math.max(1,...Array.from(bins.values()).map(hours));
    pointers.forEach(({ group,bar,dot },h) => {
      setPressed(group,h===hour);
      if (renderedMode !== mode) {
        const [x2,y2] = polar(h,82 + 45 * hours(bins.get(h))/max);
        bar.setAttribute('x2',String(x2)); bar.setAttribute('y2',String(y2));
        group.setAttribute('aria-label',clockText(h)+', '+hourText(hours(bins.get(h)))+' of '+mode);
      }
      dot.setAttribute('r', h===hour ? '5' : '2.5');
    });
    renderedMode = mode;
    centerTime!.textContent = clockText(hour);
    centerHours!.textContent = hourText(hours(bin));
    detail.replaceChildren(el('span','st-detail-kicker',clockText(hour) + '–' + clockText((hour + 1) % 24) + ' · Tehran'),el('h3','st-chart-hero',hourText(hours(bin))));
    if (!bin) {
      detail.append(listEmpty('No records for this hour.'));
      return;
    }
    detail.append(statRow('Recorded plays', countText(mode === 'music' ? bin.musicPlays : bin.podcastPlays)));
    if (mode === 'music') {
      detail.append(smallHeading('Artists you reached for at this hour'));
      if (!bin.topArtists.length) detail.append(listEmpty('No artist breakdown for this hour.'));
      bin.topArtists.slice(0,4).forEach(artist => {
        const row = el('div','st-chart-list-row');
        row.append(el('span','',artist.artist),el('strong','',countText(artist.plays) + (artist.plays === 1 ? ' play' : ' plays')));
        detail.append(row);
      });
    } else {
      detail.append(smallHeading('Shows you listened to at this hour'));
      if (!bin.topShows.length) detail.append(listEmpty('No show breakdown for this hour.'));
      bin.topShows.slice(0,4).forEach(show => {
        const row = el('div','st-chart-list-row');
        row.append(el('span','',show.show),el('strong','',hourText(show.hours)));
        detail.append(row);
      });
    }
  }
  function setMode(nextMode: ClockMode) {
    const peak = peaks[nextMode];
    if (peak === null) return;
    mode = nextMode;
    root.dataset.mode=mode;
    setPressed(musicBtn,mode==='music');
    setPressed(podcastBtn,mode==='podcast');
    selectHour(peak);
  }
  musicBtn.addEventListener('click',()=>setMode('music'));
  podcastBtn.addEventListener('click',()=>setMode('podcast'));
  slider.addEventListener('input',()=>selectHour(Number(slider.value)));
  renderDial();
  setMode(musicBtn.disabled ? 'podcast' : 'music');
}
