// Custom interactive SVG visualizations for Amir Wrapped.
// Pure DOM/SVG — deterministic layouts, crisp typography, hover tooltips, click inspection.

import type {
  IGalaxyCluster,
  IGalaxyEdge,
  IGalaxyNode,
  IHourlyClockBin,
  IMonthlyTimelinePoint,
  IMusicalEra,
  IShuffleArtistPoint,
} from '../types.js';

export interface ITooltipController {
  show: (evt: MouseEvent | FocusEvent, html: string) => void;
  move: (evt: MouseEvent) => void;
  hide: () => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const CLUSTER_PALETTE = [
  '#e5a94c', // Warm Amber
  '#52b7ad', // Persian Turquoise
  '#d96c59', // Terracotta Coral
  '#8aa4e6', // Soft Lapis
  '#b5c97a', // Olive Sage
  '#d18db8', // Muted Rose
];

export const RIVER_PALETTE = [
  '#b84a27', // Terracotta
  '#235789', // Prussian Blue
  '#c98a2c', // Ochre
  '#2f7a6d', // Verdigris
  '#6c4f7a', // Plum
  '#8c5a2b', // Umber
  '#b7b0a3', // Other artists neutral
];

// ============================================================================
// 1. CHAPTER 01 — MUSICAL ERAS STACKED MONTHLY STREAM / BAR RIVER + GAP HATCH
// ============================================================================

export function renderErasTimelineSvg(params: {
  container: HTMLElement;
  monthly: IMonthlyTimelinePoint[];
  eras: IMusicalEra[];
  topRiverArtists: string[];
  selectedEraId: string | null;
  tooltip: ITooltipController;
  onSelectEra: (eraId: string) => void;
}): void {
  const { container, monthly, eras, topRiverArtists, selectedEraId, tooltip, onSelectEra } = params;
  container.innerHTML = '';

  if (monthly.length === 0) {
    container.innerHTML = '<p class="lead">No monthly music timeline points available.</p>';
    return;
  }

  const width = 1040;
  const height = 340;
  const pad = { top: 44, right: 24, bottom: 48, left: 48 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxHours = Math.max(
    4,
    ...monthly.map((m) => m.musicHours),
  );
  const slotW = plotW / Math.max(1, monthly.length);
  const barW = Math.max(3, slotW * 0.78);

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'viz-svg',
    role: 'img',
    'aria-label': 'Monthly listening hours by dominant artists and musical eras with coverage gaps highlighted',
  });

  // Hatch pattern for unrecorded coverage gaps
  const defs = svgEl('defs');
  const pattern = svgEl('pattern', {
    id: 'gap-hatch-pattern',
    width: 8,
    height: 8,
    patternUnits: 'userSpaceOnUse',
    patternTransform: 'rotate(45)',
  });
  pattern.appendChild(
    svgEl('line', {
      x1: 0,
      y1: 0,
      x2: 0,
      y2: 8,
      stroke: 'rgba(24, 23, 21, 0.24)',
      'stroke-width': 2.2,
    }),
  );
  defs.appendChild(pattern);
  svg.appendChild(defs);

  // Horizontal gridlines
  const yTicks = 4;
  for (let t = 0; t <= yTicks; t += 1) {
    const val = (maxHours / yTicks) * t;
    const y = pad.top + plotH - (val / maxHours) * plotH;
    svg.appendChild(
      svgEl('line', {
        x1: pad.left,
        x2: width - pad.right,
        y1: y,
        y2: y,
        stroke: 'rgba(24, 23, 21, 0.09)',
        'stroke-width': 1,
      }),
    );
    const lbl = svgEl('text', {
      x: pad.left - 8,
      y: y + 4,
      'text-anchor': 'end',
      fill: '#5a554c',
      'font-size': 11,
      'font-family': 'IBM Plex Mono, monospace',
    });
    lbl.textContent = `${Math.round(val)}h`;
    svg.appendChild(lbl);
  }

  // Era background bands & top bracket labels
  const monthIdxMap = new Map<string, number>();
  monthly.forEach((m, idx) => monthIdxMap.set(m.monthKey, idx));

  eras.forEach((era, eIdx) => {
    const startIdx = monthIdxMap.get(era.startMonth) ?? 0;
    const endIdx = monthIdxMap.get(era.endMonth) ?? monthly.length - 1;
    const x0 = pad.left + startIdx * slotW;
    const x1 = pad.left + (endIdx + 1) * slotW;
    const isSel = era.id === selectedEraId;

    const band = svgEl('rect', {
      x: x0,
      y: pad.top,
      width: Math.max(4, x1 - x0),
      height: plotH,
      fill: isSel ? 'rgba(184, 74, 39, 0.07)' : eIdx % 2 === 0 ? 'rgba(24, 23, 21, 0.018)' : 'transparent',
      cursor: 'pointer',
    });
    band.addEventListener('click', () => onSelectEra(era.id));
    svg.appendChild(band);

    // Bracket line at top
    svg.appendChild(
      svgEl('line', {
        x1: x0 + 2,
        x2: Math.max(x0 + 4, x1 - 2),
        y1: pad.top - 10,
        y2: pad.top - 10,
        stroke: isSel ? '#b84a27' : 'rgba(24, 23, 21, 0.35)',
        'stroke-width': isSel ? 2.5 : 1.2,
      }),
    );

    if (x1 - x0 >= 70) {
      const cap = svgEl('text', {
        x: (x0 + x1) / 2,
        y: pad.top - 18,
        'text-anchor': 'middle',
        fill: isSel ? '#b84a27' : '#5a554c',
        'font-size': 11,
        'font-weight': isSel ? 600 : 500,
        'font-family': 'IBM Plex Mono, monospace',
        cursor: 'pointer',
      });
      cap.textContent = `ERA 0${era.index + 1}`;
      cap.addEventListener('click', () => onSelectEra(era.id));
      svg.appendChild(cap);
    }
  });

  // Artist palette mapping
  const riverArtists = topRiverArtists.slice(0, 6);
  const artistColor = new Map<string, string>();
  riverArtists.forEach((a, i) => artistColor.set(a, RIVER_PALETTE[i]!));

  // Monthly stacked bars or hatched coverage gap columns
  monthly.forEach((m, idx) => {
    const x = pad.left + idx * slotW + (slotW - barW) / 2;

    if (m.isCoverageGap) {
      const gapRect = svgEl('rect', {
        x,
        y: pad.top + 8,
        width: barW,
        height: plotH - 8,
        fill: 'url(#gap-hatch-pattern)',
        stroke: 'rgba(24, 23, 21, 0.25)',
        'stroke-width': 0.8,
        'stroke-dasharray': '3,2',
      });
      gapRect.addEventListener('mouseenter', (e) => {
        tooltip.show(
          e,
          `<div class="viz-tooltip-title">${escapeHtml(m.label)}</div>
           <div class="viz-tooltip-meta">UNRECORDED COVERAGE GAP</div>
           <div>Zero recorded plays in this month. Treated as missing telemetry—never as musical silence.</div>`,
        );
      });
      gapRect.addEventListener('mousemove', (e) => tooltip.move(e));
      gapRect.addEventListener('mouseleave', () => tooltip.hide());
      svg.appendChild(gapRect);
      return;
    }

    const totalBarH = (m.musicHours / maxHours) * plotH;
    let yCursor = pad.top + plotH;

    // Build segments for topRiverArtists present in this month's topArtists, then remainder "Other"
    let allocatedHours = 0;
    const segments: Array<{ label: string; hours: number; color: string }> = [];
    for (const a of riverArtists) {
      const found = m.topArtists.find((ta) => ta.artist === a);
      if (found && found.hours > 0) {
        segments.push({ label: a, hours: found.hours, color: artistColor.get(a)! });
        allocatedHours += found.hours;
      }
    }
    const otherHours = Math.max(0, m.musicHours - allocatedHours);
    if (otherHours > 0.01) {
      segments.push({ label: 'Other artists', hours: otherHours, color: RIVER_PALETTE[6]! });
    }

    const hitGroup = svgEl('g', { cursor: 'pointer' });
    for (const seg of segments) {
      const segH = (seg.hours / Math.max(0.001, m.musicHours)) * totalBarH;
      yCursor -= segH;
      hitGroup.appendChild(
        svgEl('rect', {
          x,
          y: yCursor,
          width: barW,
          height: Math.max(0.8, segH),
          fill: seg.color,
        }),
      );
    }

    // Invisible full-height hover target
    hitGroup.appendChild(
      svgEl('rect', {
        x: pad.left + idx * slotW,
        y: pad.top,
        width: slotW,
        height: plotH,
        fill: 'transparent',
      }),
    );

    const topLines = m.topArtists
      .slice(0, 3)
      .map((ta) => `${escapeHtml(ta.artist)} (${ta.hours.toFixed(1)}h)`)
      .join('<br/>');

    hitGroup.addEventListener('mouseenter', (e) => {
      tooltip.show(
        e,
        `<div class="viz-tooltip-title">${escapeHtml(m.label)}</div>
         <div class="viz-tooltip-meta">${m.musicHours.toFixed(1)}h music · ${m.playCount} plays · ${m.sourceMix.toUpperCase()}</div>
         <div>${topLines || 'No dominant artist'}</div>`,
      );
    });
    hitGroup.addEventListener('mousemove', (e) => tooltip.move(e));
    hitGroup.addEventListener('mouseleave', () => tooltip.hide());
    hitGroup.addEventListener('click', () => {
      const containingEra = eras.find(
        (era) => m.monthKey >= era.startMonth && m.monthKey <= era.endMonth,
      );
      if (containingEra) onSelectEra(containingEra.id);
    });

    svg.appendChild(hitGroup);
  });

  // Year labels on X-axis
  let lastYear = '';
  monthly.forEach((m, idx) => {
    const yr = m.monthKey.slice(0, 4);
    if (yr !== lastYear) {
      lastYear = yr;
      const x = pad.left + idx * slotW + slotW / 2;
      svg.appendChild(
        svgEl('line', {
          x1: pad.left + idx * slotW,
          x2: pad.left + idx * slotW,
          y1: pad.top + plotH,
          y2: pad.top + plotH + 6,
          stroke: 'rgba(24, 23, 21, 0.35)',
        }),
      );
      const t = svgEl('text', {
        x: x + 2,
        y: pad.top + plotH + 22,
        fill: '#181715',
        'font-size': 12,
        'font-weight': 600,
        'font-family': 'IBM Plex Mono, monospace',
      });
      t.textContent = yr;
      svg.appendChild(t);
    }
  });

  container.appendChild(svg);
}

// ============================================================================
// 2. CHAPTER 02 — INTERACTIVE TASTE GALAXY (DETERMINISTIC FORCE GRAPH + DRAG)
// ============================================================================

interface ILayoutNode extends IGalaxyNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
}

export interface ITasteGalaxySelection {
  activeClusterId: number | null;
  selectedArtistId: string | null;
}

export interface ITasteGalaxyController {
  setHighlight: (selection: ITasteGalaxySelection) => void;
  destroy: () => void;
}

export function renderTasteGalaxySvg(params: {
  container: HTMLElement;
  nodes: IGalaxyNode[];
  edges: IGalaxyEdge[];
  clusters: IGalaxyCluster[];
  activeClusterId: number | null;
  selectedArtistId: string | null;
  tooltip: ITooltipController;
  onSelectArtist: (nodeId: string) => void;
}): ITasteGalaxyController {
  const {
    container,
    nodes,
    edges,
    clusters,
    activeClusterId,
    selectedArtistId,
    tooltip,
    onSelectArtist,
  } = params;
  container.innerHTML = '';

  if (nodes.length === 0) {
    container.innerHTML =
      '<p class="galaxy-dossier-empty">Not enough co-listening session pairs to construct a network yet.</p>';
    return {
      setHighlight: () => {},
      destroy: () => {
        tooltip.hide();
        container.innerHTML = '';
      },
    };
  }

  const width = 760;
  const height = 540;
  const cx = width / 2;
  const cy = height / 2;

  const maxHours = Math.max(1, ...nodes.map((n) => n.hours));
  const clusterOrder = new Map<number, number>();
  clusters.forEach((c, idx) => clusterOrder.set(c.id, idx));

  // Deterministic initial placement grouped around cluster anchor angles
  const layoutNodes: ILayoutNode[] = nodes.map((n, i) => {
    const cIdx = clusterOrder.get(n.clusterId) ?? 0;
    const cCount = Math.max(1, clusters.length);
    const baseAngle = (cIdx / cCount) * Math.PI * 2 - Math.PI / 2;
    const jitterAngle = baseAngle + (((i * 73) % 100) / 100 - 0.5) * 1.1;
    const dist = 115 + (((i * 37) % 100) / 100) * 110;
    const r = 7 + Math.sqrt(n.hours / maxHours) * 19;
    return {
      ...n,
      x: cx + Math.cos(jitterAngle) * dist,
      y: cy + Math.sin(jitterAngle) * dist,
      vx: 0,
      vy: 0,
      r,
    };
  });

  const nodeMap = new Map<string, ILayoutNode>();
  for (const ln of layoutNodes) nodeMap.set(ln.id, ln);

  // Settle layout deterministically (110 spring-repulsion iterations — takes < 4ms)
  for (let iter = 0; iter < 110; iter += 1) {
    // Repulsion between all node pairs
    for (let i = 0; i < layoutNodes.length; i += 1) {
      const a = layoutNodes[i]!;
      for (let j = i + 1; j < layoutNodes.length; j += 1) {
        const b = layoutNodes[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        if (dist < 1) {
          dx = 1;
          dy = 0.5;
          dist = 1.12;
        }
        const minGap = a.r + b.r + 22;
        const repulse = dist < minGap ? 2200 / (dist * dist) : 780 / (dist * dist);
        const fx = (dx / dist) * repulse;
        const fy = (dy / dist) * repulse;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    // Spring attraction along PMI co-listening edges
    for (const e of edges) {
      const s = nodeMap.get(e.source);
      const t = nodeMap.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const sameCluster = s.clusterId === t.clusterId;
      const desired = sameCluster ? 85 : 175;
      const strength = sameCluster ? 0.025 : 0.012;
      const pull = (dist - desired) * strength;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    // Gentle gravity toward center + damping + bounds
    for (const n of layoutNodes) {
      n.vx += (cx - n.x) * 0.006;
      n.vy += (cy - n.y) * 0.006;
      n.vx *= 0.78;
      n.vy *= 0.78;
      n.x = Math.max(n.r + 24, Math.min(width - n.r - 24, n.x + n.vx));
      n.y = Math.max(n.r + 24, Math.min(height - n.r - 28, n.y + n.vy));
    }
  }

  // Adjacency for 1-hop hover highlighting
  const neighborIds = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!neighborIds.has(e.source)) neighborIds.set(e.source, new Set());
    if (!neighborIds.has(e.target)) neighborIds.set(e.target, new Set());
    neighborIds.get(e.source)!.add(e.target);
    neighborIds.get(e.target)!.add(e.source);
  }

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'viz-svg',
    role: 'img',
    'aria-label': 'Interactive artist co-listening network graph',
  });

  // Subtle concentric orbital reference rings
  for (const rad of [110, 200]) {
    svg.appendChild(
      svgEl('circle', {
        cx,
        cy,
        r: rad,
        fill: 'none',
        stroke: 'rgba(242, 239, 233, 0.05)',
        'stroke-dasharray': '3,5',
      }),
    );
  }

  const edgeGroup = svgEl('g');
  const nodeGroup = svgEl('g');
  svg.appendChild(edgeGroup);
  svg.appendChild(nodeGroup);

  const edgeEls: Array<{ edge: IGalaxyEdge; el: SVGLineElement }> = [];
  for (const e of edges) {
    const s = nodeMap.get(e.source);
    const t = nodeMap.get(e.target);
    if (!s || !t) continue;
    const isVisibleCluster =
      activeClusterId === null || s.clusterId === activeClusterId || t.clusterId === activeClusterId;
    const line = svgEl('line', {
      x1: s.x,
      y1: s.y,
      x2: t.x,
      y2: t.y,
      stroke: 'rgba(242, 239, 233, 0.22)',
      'stroke-width': Math.min(3.2, 0.7 + e.weight * 0.45),
      opacity: isVisibleCluster ? 0.55 : 0.08,
    });
    edgeGroup.appendChild(line);
    edgeEls.push({ edge: e, el: line });
  }

  let currentClusterId = activeClusterId;
  let currentSelectedArtistId = selectedArtistId;
  let destroyed = false;
  const activeDragCleanups = new Set<() => void>();

  const nodeEls = new Map<
    string,
    {
      g: SVGGElement;
      circle: SVGCircleElement;
      label: SVGTextElement | null;
      node: ILayoutNode;
    }
  >();

  const createNodeLabel = (n: ILayoutNode, isSel: boolean): SVGTextElement => {
    const lbl = svgEl('text', {
      x: 0,
      y: n.r + 13,
      'text-anchor': 'middle',
      fill: isSel ? '#ffffff' : '#e6e2d8',
      'font-size': isSel ? 11.5 : 10.2,
      'font-weight': isSel ? 600 : 500,
      'font-family': 'Plus Jakarta Sans, sans-serif',
    });
    lbl.textContent = n.artist.length > 20 ? `${n.artist.slice(0, 18)}…` : n.artist;
    return lbl;
  };

  const updateNodeSelectionVisuals = () => {
    for (const [id, entry] of nodeEls) {
      const isSel = id === currentSelectedArtistId;
      entry.circle.setAttribute('fill-opacity', isSel ? '0.98' : '0.85');
      entry.circle.setAttribute('stroke', isSel ? '#ffffff' : '#0d121f');
      entry.circle.setAttribute('stroke-width', isSel ? '2.4' : '1.4');

      const shouldShowLabel = entry.node.r >= 11.5 || isSel || nodes.length <= 26;
      if (shouldShowLabel) {
        if (!entry.label) {
          entry.label = createNodeLabel(entry.node, isSel);
          entry.g.appendChild(entry.label);
        } else {
          entry.label.setAttribute('fill', isSel ? '#ffffff' : '#e6e2d8');
          entry.label.setAttribute('font-size', isSel ? '11.5' : '10.2');
          entry.label.setAttribute('font-weight', isSel ? '600' : '500');
        }
      } else if (entry.label) {
        entry.g.removeChild(entry.label);
        entry.label = null;
      }
    }
  };

  const applyHighlight = (focusId: string | null) => {
    if (destroyed) return;
    const activeId = focusId ?? currentSelectedArtistId;
    const connected = activeId ? neighborIds.get(activeId) ?? new Set<string>() : null;

    for (const { edge, el } of edgeEls) {
      const s = nodeMap.get(edge.source)!;
      const t = nodeMap.get(edge.target)!;
      const clusterOk =
        currentClusterId === null ||
        s.clusterId === currentClusterId ||
        t.clusterId === currentClusterId;

      if (activeId) {
        const incident = edge.source === activeId || edge.target === activeId;
        el.setAttribute('opacity', incident ? '0.88' : '0.07');
        el.setAttribute('stroke', incident ? '#e5a94c' : 'rgba(242, 239, 233, 0.2)');
      } else {
        el.setAttribute('opacity', clusterOk ? '0.45' : '0.07');
        el.setAttribute('stroke', 'rgba(242, 239, 233, 0.22)');
      }
    }

    for (const [id, { g, node }] of nodeEls) {
      const clusterOk = currentClusterId === null || node.clusterId === currentClusterId;
      if (activeId) {
        const keep = id === activeId || (connected?.has(id) ?? false);
        g.setAttribute('opacity', keep ? '1' : '0.2');
      } else {
        g.setAttribute('opacity', clusterOk ? '1' : '0.18');
      }
    }
  };

  for (const n of layoutNodes) {
    const cIdx = clusterOrder.get(n.clusterId) ?? 0;
    const color = CLUSTER_PALETTE[cIdx % CLUSTER_PALETTE.length]!;
    const isSel = n.id === currentSelectedArtistId;

    const g = svgEl('g', {
      transform: `translate(${n.x}, ${n.y})`,
      cursor: 'grab',
    });

    if (n.bridgeScore >= 0.38) {
      g.appendChild(
        svgEl('circle', {
          cx: 0,
          cy: 0,
          r: n.r + 4.5,
          fill: 'none',
          stroke: color,
          'stroke-width': 1.2,
          'stroke-dasharray': '2,2',
          opacity: 0.8,
        }),
      );
    }

    const circle = svgEl('circle', {
      cx: 0,
      cy: 0,
      r: n.r,
      fill: color,
      'fill-opacity': isSel ? 0.98 : 0.85,
      stroke: isSel ? '#ffffff' : '#0d121f',
      'stroke-width': isSel ? 2.4 : 1.4,
    });
    g.appendChild(circle);

    // Label top or selected or larger artists cleanly
    let label: SVGTextElement | null = null;
    if (n.r >= 11.5 || isSel || nodes.length <= 26) {
      label = createNodeLabel(n, isSel);
      g.appendChild(label);
    }

    // Hover + Click + Drag
    let dragging = false;
    let moved = false;

    g.addEventListener('mouseenter', (e) => {
      if (!dragging) applyHighlight(n.id);
      tooltip.show(
        e,
        `<div class="viz-tooltip-title">${escapeHtml(n.artist)}</div>
         <div class="viz-tooltip-meta">${n.hours.toFixed(1)}h · ${n.sustainedPlays} sustained plays · Peak ${String(n.peakHourTehran).padStart(2, '0')}:00 Tehran</div>
         <div>Cluster: ${escapeHtml(n.clusterLabel)}${n.bridgeScore >= 0.35 ? `<br/>Cross-cluster bridge: ${Math.round(n.bridgeScore * 100)}%` : ''}</div>`,
      );
    });
    g.addEventListener('mousemove', (e) => tooltip.move(e));
    g.addEventListener('mouseleave', () => {
      if (!dragging) applyHighlight(null);
      tooltip.hide();
    });

    g.addEventListener('pointerdown', (ev) => {
      if (destroyed || activeDragCleanups.size > 0 || ev.isPrimary === false) return;
      const pointerId = ev.pointerId;
      dragging = true;
      moved = false;
      g.setAttribute('cursor', 'grabbing');
      const pt = svg.createSVGPoint();
      const onMove = (mEv: PointerEvent) => {
        if (!dragging || destroyed || mEv.pointerId !== pointerId) return;
        moved = true;
        pt.x = mEv.clientX;
        pt.y = mEv.clientY;
        const ctm = svg.getScreenCTM();
        if (!ctm) return;
        const local = pt.matrixTransform(ctm.inverse());
        n.x = Math.max(n.r + 16, Math.min(width - n.r - 16, local.x));
        n.y = Math.max(n.r + 16, Math.min(height - n.r - 16, local.y));
        g.setAttribute('transform', `translate(${n.x}, ${n.y})`);
        for (const { edge, el } of edgeEls) {
          if (edge.source === n.id) {
            el.setAttribute('x1', String(n.x));
            el.setAttribute('y1', String(n.y));
          } else if (edge.target === n.id) {
            el.setAttribute('x2', String(n.x));
            el.setAttribute('y2', String(n.y));
          }
        }
      };
      const cleanupDrag = () => {
        dragging = false;
        g.setAttribute('cursor', 'grab');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        activeDragCleanups.delete(cleanupDrag);
      };
      const onUp = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pointerId) return;
        cleanupDrag();
        if (!moved && !destroyed) {
          onSelectArtist(n.id);
        }
      };
      const onCancel = (cancelEv: PointerEvent) => {
        if (cancelEv.pointerId !== pointerId) return;
        cleanupDrag();
        applyHighlight(null);
        tooltip.hide();
      };
      activeDragCleanups.add(cleanupDrag);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      ev.preventDefault();
    });

    nodeGroup.appendChild(g);
    nodeEls.set(n.id, { g, circle, label, node: n });
  }

  const setHighlight = (selection: ITasteGalaxySelection) => {
    if (destroyed) return;
    currentClusterId = selection.activeClusterId;
    currentSelectedArtistId = selection.selectedArtistId;
    updateNodeSelectionVisuals();
    applyHighlight(null);
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    for (const cleanup of Array.from(activeDragCleanups)) {
      cleanup();
    }
    tooltip.hide();
    container.innerHTML = '';
  };

  applyHighlight(null);
  container.appendChild(svg);

  return { setHighlight, destroy };
}

// ============================================================================
// 3. CHAPTER 03 — 24-HOUR TEHRAN POLAR LISTENING CLOCK
// ============================================================================

export type TClockVizMode = 'music_podcast' | 'weekday_weekend' | 'skip_rate';

function polarPoint(cx: number, cy: number, r: number, angleRad: number): [number, number] {
  return [cx + r * Math.cos(angleRad), cy + r * Math.sin(angleRad)];
}

function describeRingSector(
  cx: number,
  cy: number,
  rInner: number,
  rOuter: number,
  startAngle: number,
  endAngle: number,
): string {
  const [x1, y1] = polarPoint(cx, cy, rOuter, startAngle);
  const [x2, y2] = polarPoint(cx, cy, rOuter, endAngle);
  const [x3, y3] = polarPoint(cx, cy, rInner, endAngle);
  const [x4, y4] = polarPoint(cx, cy, rInner, startAngle);
  return [
    `M ${x1.toFixed(2)} ${y1.toFixed(2)}`,
    `A ${rOuter.toFixed(2)} ${rOuter.toFixed(2)} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`,
    `L ${x3.toFixed(2)} ${y3.toFixed(2)}`,
    `A ${rInner.toFixed(2)} ${rInner.toFixed(2)} 0 0 0 ${x4.toFixed(2)} ${y4.toFixed(2)}`,
    'Z',
  ].join(' ');
}

export function renderListeningClockSvg(params: {
  container: HTMLElement;
  bins: IHourlyClockBin[];
  mode: TClockVizMode;
  selectedHour: number;
  tooltip: ITooltipController;
  onSelectHour: (hour: number) => void;
}): void {
  const { container, bins, mode, selectedHour, tooltip, onSelectHour } = params;
  container.innerHTML = '';

  const size = 470;
  const cx = size / 2;
  const cy = size / 2;
  const innerR = 64;
  const maxR = 190;
  const span = maxR - innerR;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${size} ${size}`,
    class: 'viz-svg',
    style: 'max-width: 470px;',
    role: 'img',
    'aria-label': '24-hour circular listening clock in Asia/Tehran local time',
  });

  // Concentric radial guides
  for (const frac of [0.33, 0.66, 1]) {
    svg.appendChild(
      svgEl('circle', {
        cx,
        cy,
        r: innerR + span * frac,
        fill: 'none',
        stroke: 'rgba(244, 239, 230, 0.1)',
        'stroke-dasharray': frac < 1 ? '2,4' : 'none',
      }),
    );
  }

  // Subtle night arc indicator (22:00 - 04:00 Tehran)
  const sliceRad = (Math.PI * 2) / 24;
  const hourToAngle = (h: number) => (h / 24) * Math.PI * 2 - Math.PI / 2;

  const maxPrimary = Math.max(
    0.5,
    ...bins.map((b) => {
      if (mode === 'music_podcast') return b.musicHours + b.podcastHours;
      if (mode === 'weekday_weekend') return Math.max(b.weekdayMusicHours, b.weekendMusicHours);
      return Math.max(0.25, b.skipRate);
    }),
  );

  bins.forEach((bin) => {
    const a0 = hourToAngle(bin.hour) + 0.018;
    const a1 = hourToAngle(bin.hour + 1) - 0.018;
    const isSel = bin.hour === selectedHour;

    const g = svgEl('g', { cursor: 'pointer' });

    if (mode === 'music_podcast') {
      const mR = innerR + (bin.musicHours / maxPrimary) * span;
      const pR = innerR + ((bin.musicHours + bin.podcastHours) / maxPrimary) * span;

      if (bin.musicHours > 0) {
        g.appendChild(
          svgEl('path', {
            d: describeRingSector(cx, cy, innerR, mR, a0, a1),
            fill: isSel ? '#f0be67' : '#d8a24a',
            'fill-opacity': isSel ? 1 : 0.84,
            stroke: isSel ? '#ffffff' : '#141923',
            'stroke-width': isSel ? 1.8 : 0.8,
          }),
        );
      }
      if (bin.podcastHours > 0) {
        g.appendChild(
          svgEl('path', {
            d: describeRingSector(cx, cy, Math.max(innerR, mR), pR, a0, a1),
            fill: '#4fb0a6',
            'fill-opacity': isSel ? 1 : 0.88,
            stroke: isSel ? '#ffffff' : '#141923',
            'stroke-width': isSel ? 1.6 : 0.6,
          }),
        );
      }
    } else if (mode === 'weekday_weekend') {
      const mid = (a0 + a1) / 2;
      const wdR = innerR + (bin.weekdayMusicHours / maxPrimary) * span;
      const weR = innerR + (bin.weekendMusicHours / maxPrimary) * span;
      g.appendChild(
        svgEl('path', {
          d: describeRingSector(cx, cy, innerR, wdR, a0, mid),
          fill: '#89a3d6',
          'fill-opacity': isSel ? 1 : 0.85,
        }),
      );
      g.appendChild(
        svgEl('path', {
          d: describeRingSector(cx, cy, innerR, weR, mid, a1),
          fill: '#e5a94c',
          'fill-opacity': isSel ? 1 : 0.88,
        }),
      );
    } else {
      const sR = innerR + (bin.skipRate / maxPrimary) * span;
      g.appendChild(
        svgEl('path', {
          d: describeRingSector(cx, cy, innerR, sR, a0, a1),
          fill: bin.skipRate > 0.3 ? '#d96c59' : '#639b8f',
          'fill-opacity': isSel ? 1 : 0.86,
          stroke: isSel ? '#ffffff' : '#141923',
          'stroke-width': isSel ? 1.8 : 0.8,
        }),
      );
    }

    // Full clickable sector overlay
    g.appendChild(
      svgEl('path', {
        d: describeRingSector(cx, cy, innerR, maxR + 12, a0, a1),
        fill: 'transparent',
      }),
    );

    const topArtist = bin.topArtists[0]
      ? `Signature artist: ${escapeHtml(bin.topArtists[0].artist)} (${bin.topArtists[0].lift.toFixed(1)}× lift)`
      : 'No dominant lift artist';

    g.addEventListener('mouseenter', (e) => {
      tooltip.show(
        e,
        `<div class="viz-tooltip-title">${bin.label} – ${String((bin.hour + 1) % 24).padStart(2, '0')}:00 Tehran</div>
         <div class="viz-tooltip-meta">${bin.musicHours.toFixed(1)}h music · ${bin.podcastHours.toFixed(1)}h podcasts · ${Math.round(bin.skipRate * 100)}% skip rate</div>
         <div>${topArtist}</div>`,
      );
    });
    g.addEventListener('mousemove', (e) => tooltip.move(e));
    g.addEventListener('mouseleave', () => tooltip.hide());
    g.addEventListener('click', () => onSelectHour(bin.hour));

    svg.appendChild(g);

    // Hour labels every 3 hours
    if (bin.hour % 3 === 0) {
      const labelAngle = hourToAngle(bin.hour) + sliceRad / 2;
      const [lx, ly] = polarPoint(cx, cy, maxR + 22, labelAngle);
      const t = svgEl('text', {
        x: lx,
        y: ly + 4,
        'text-anchor': 'middle',
        fill: bin.hour === selectedHour ? '#ffffff' : '#adb6c7',
        'font-size': 11,
        'font-weight': bin.hour % 6 === 0 ? 600 : 400,
        'font-family': 'IBM Plex Mono, monospace',
      });
      t.textContent = `${String(bin.hour).padStart(2, '0')}h`;
      svg.appendChild(t);
    }
  });

  // Center medallion showing selected hour
  svg.appendChild(
    svgEl('circle', {
      cx,
      cy,
      r: innerR - 4,
      fill: '#141923',
      stroke: 'rgba(244, 239, 230, 0.2)',
    }),
  );

  const selBin = bins[selectedHour] ?? bins[0]!;
  const centerTop = svgEl('text', {
    x: cx,
    y: cy - 6,
    'text-anchor': 'middle',
    fill: '#f4efe6',
    'font-size': 20,
    'font-family': 'Fraunces, serif',
  });
  centerTop.textContent = selBin.label;
  svg.appendChild(centerTop);

  const centerSub = svgEl('text', {
    x: cx,
    y: cy + 14,
    'text-anchor': 'middle',
    fill: '#d8a24a',
    'font-size': 10,
    'font-family': 'IBM Plex Mono, monospace',
  });
  centerSub.textContent = 'ASIA/TEHRAN';
  svg.appendChild(centerSub);

  container.appendChild(svg);
}

// ============================================================================
// 4. CHAPTER 04 — SHUFFLE PARADOX SKIP-STOPPER SCATTER PLOT
// ============================================================================

export function renderShuffleScatterSvg(params: {
  container: HTMLElement;
  points: IShuffleArtistPoint[];
  avgHoldRate: number;
  tooltip: ITooltipController;
}): void {
  const { container, points, avgHoldRate, tooltip } = params;
  container.innerHTML = '';

  if (points.length === 0) {
    container.innerHTML =
      '<p class="stat-detail">Not enough shuffle-exposed artists (minimum exposure threshold) to chart.</p>';
    return;
  }

  const width = 980;
  const height = 350;
  const pad = { top: 32, right: 34, bottom: 52, left: 60 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const minExp = Math.max(1, Math.min(...points.map((p) => p.shuffleExposedPlays)));
  const maxExp = Math.max(minExp + 5, ...points.map((p) => p.shuffleExposedPlays));
  const logMin = Math.log10(minExp);
  const logMax = Math.log10(maxExp);

  const xScale = (exp: number) =>
    pad.left + ((Math.log10(Math.max(minExp, exp)) - logMin) / Math.max(0.1, logMax - logMin)) * plotW;
  const yScale = (hold: number) => pad.top + plotH - hold * plotH;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'viz-svg',
    role: 'img',
    'aria-label': 'Scatter plot of shuffle exposure versus shuffle hold rate per artist',
  });

  // Y gridlines (0%, 25%, 50%, 75%, 100%)
  for (const pct of [0, 0.25, 0.5, 0.75, 1]) {
    const y = yScale(pct);
    svg.appendChild(
      svgEl('line', {
        x1: pad.left,
        x2: width - pad.right,
        y1: y,
        y2: y,
        stroke: 'rgba(21, 20, 18, 0.09)',
      }),
    );
    const t = svgEl('text', {
      x: pad.left - 10,
      y: y + 4,
      'text-anchor': 'end',
      fill: '#5a564f',
      'font-size': 11,
      'font-family': 'IBM Plex Mono, monospace',
    });
    t.textContent = `${Math.round(pct * 100)}%`;
    svg.appendChild(t);
  }

  // Baseline average hold-rate line
  const avgY = yScale(avgHoldRate);
  svg.appendChild(
    svgEl('line', {
      x1: pad.left,
      x2: width - pad.right,
      y1: avgY,
      y2: avgY,
      stroke: '#b5352a',
      'stroke-dasharray': '5,4',
      'stroke-width': 1.3,
    }),
  );
  const avgLbl = svgEl('text', {
    x: width - pad.right,
    y: avgY - 7,
    'text-anchor': 'end',
    fill: '#b5352a',
    'font-size': 10.5,
    'font-family': 'IBM Plex Mono, monospace',
  });
  avgLbl.textContent = `Baseline shuffle hold: ${Math.round(avgHoldRate * 100)}%`;
  svg.appendChild(avgLbl);

  // Axis captions
  const xCap = svgEl('text', {
    x: pad.left + plotW / 2,
    y: height - 12,
    'text-anchor': 'middle',
    fill: '#5a564f',
    'font-size': 11,
    'font-family': 'IBM Plex Mono, monospace',
  });
  xCap.textContent = 'SHUFFLE-EXPOSED PLAYS (LOG SCALE) →';
  svg.appendChild(xCap);

  const yCap = svgEl('text', {
    x: 16,
    y: pad.top + plotH / 2,
    transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
    'text-anchor': 'middle',
    fill: '#5a564f',
    'font-size': 11,
    'font-family': 'IBM Plex Mono, monospace',
  });
  yCap.textContent = 'SHUFFLE HOLD RATE (%)';
  svg.appendChild(yCap);

  // Determine notable labels (top 4 skip-stoppers + bottom 3 most skipped)
  const byHoldDesc = [...points].sort((a, b) => b.shuffleHoldRate - a.shuffleHoldRate);
  const labelSet = new Set<string>([
    ...byHoldDesc.slice(0, 4).map((p) => p.artist),
    ...byHoldDesc.slice(-3).map((p) => p.artist),
  ]);

  for (const pt of points) {
    const cx = xScale(pt.shuffleExposedPlays);
    const cy = yScale(pt.shuffleHoldRate);
    const isStopper = pt.shuffleHoldRate >= avgHoldRate + 0.08;
    const isSkipped = pt.shuffleHoldRate <= avgHoldRate - 0.1;
    const fill = isStopper ? '#1f6b4e' : isSkipped ? '#b5352a' : '#7b7468';
    const r = Math.min(13, 5 + Math.sqrt(pt.totalSustainedPlays) * 0.35);

    const g = svgEl('g', { cursor: 'pointer' });
    g.appendChild(
      svgEl('circle', {
        cx,
        cy,
        r,
        fill,
        'fill-opacity': 0.82,
        stroke: '#ffffff',
        'stroke-width': 1.5,
      }),
    );

    if (labelSet.has(pt.artist)) {
      const t = svgEl('text', {
        x: cx,
        y: cy - r - 5,
        'text-anchor': 'middle',
        fill: '#151412',
        'font-size': 10.5,
        'font-weight': 600,
        'font-family': 'Plus Jakarta Sans, sans-serif',
      });
      t.textContent = pt.artist;
      g.appendChild(t);
    }

    g.addEventListener('mouseenter', (e) => {
      tooltip.show(
        e,
        `<div class="viz-tooltip-title">${escapeHtml(pt.artist)}</div>
         <div class="viz-tooltip-meta">${Math.round(pt.shuffleHoldRate * 100)}% held in shuffle · ${pt.shuffleExposedPlays} shuffle exposures</div>
         <div>Early shuffle skip rate: ${Math.round(pt.shuffleSkipRate * 100)}%<br/>Avg listened: ${Math.round(pt.avgListenedSec)}s · Intentional plays: ${pt.intentionalPlays}</div>`,
      );
    });
    g.addEventListener('mousemove', (e) => tooltip.move(e));
    g.addEventListener('mouseleave', () => tooltip.hide());
    svg.appendChild(g);
  }

  container.appendChild(svg);
}

// ============================================================================
// 5. CHAPTER 05 — REDISCOVERY SPARKLINE SVG STRING
// ============================================================================

export function buildSparklineSvgHtml(values: number[]): string {
  const w = 112;
  const h = 28;
  const max = Math.max(1, ...values);
  const slot = w / Math.max(1, values.length);
  const bars = values
    .map((v, i) => {
      const barH = Math.max(2, (v / max) * (h - 4));
      const x = (i * slot + 1).toFixed(1);
      const y = (h - barH).toFixed(1);
      const fill = v === 0 ? 'rgba(32, 26, 21, 0.14)' : '#8c5a2b';
      return `<rect x="${x}" y="${y}" width="${Math.max(2, slot - 2).toFixed(1)}" height="${barH.toFixed(1)}" fill="${fill}" rx="1" />`;
    })
    .join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${bars}</svg>`;
}

// ============================================================================
// 6. CHAPTER 06 — BILINGUAL PODCAST EVOLUTION CHART
// ============================================================================

export function renderPodcastYearlySvg(params: {
  container: HTMLElement;
  yearly: Array<{ year: string; persianHours: number; englishHours: number; mixedHours: number; totalPlays: number }>;
  tooltip: ITooltipController;
}): void {
  const { container, yearly, tooltip } = params;
  container.innerHTML = '';

  if (yearly.length === 0) {
    container.innerHTML = '<p class="lead">No yearly podcast timeline recorded.</p>';
    return;
  }

  const width = 520;
  const height = 220;
  const pad = { top: 18, right: 16, bottom: 34, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxH = Math.max(1, ...yearly.map((y) => y.persianHours + y.englishHours + y.mixedHours));
  const slotW = plotW / yearly.length;
  const barW = Math.min(46, slotW * 0.58);

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'viz-svg',
    role: 'img',
    'aria-label': 'Yearly podcast language estimate hours',
  });

  for (const frac of [0, 0.5, 1]) {
    const val = maxH * frac;
    const y = pad.top + plotH - frac * plotH;
    svg.appendChild(
      svgEl('line', {
        x1: pad.left,
        x2: width - pad.right,
        y1: y,
        y2: y,
        stroke: 'rgba(242, 244, 241, 0.1)',
      }),
    );
    const t = svgEl('text', {
      x: pad.left - 8,
      y: y + 4,
      'text-anchor': 'end',
      fill: '#a5bab8',
      'font-size': 10.5,
      'font-family': 'IBM Plex Mono, monospace',
    });
    t.textContent = `${val.toFixed(0)}h`;
    svg.appendChild(t);
  }

  yearly.forEach((row, idx) => {
    const x = pad.left + idx * slotW + (slotW - barW) / 2;
    const faH = (row.persianHours / maxH) * plotH;
    const enH = (row.englishHours / maxH) * plotH;
    const mixedH = (row.mixedHours / maxH) * plotH;

    const g = svgEl('g', { cursor: 'pointer' });
    if (faH > 0) {
      g.appendChild(
        svgEl('rect', {
          x,
          y: pad.top + plotH - faH,
          width: barW,
          height: faH,
          fill: '#3fb3a8',
        }),
      );
    }
    if (enH > 0) {
      g.appendChild(
        svgEl('rect', {
          x,
          y: pad.top + plotH - faH - enH,
          width: barW,
          height: enH,
          fill: '#e09f4f',
        }),
      );
    }

    if (mixedH > 0) g.appendChild(svgEl('rect', { x, y: pad.top + plotH - faH - enH - mixedH, width: barW, height: mixedH, fill: '#819191' }));
    const lbl = svgEl('text', {
      x: x + barW / 2,
      y: pad.top + plotH + 20,
      'text-anchor': 'middle',
      fill: '#f2f4f1',
      'font-size': 11,
      'font-family': 'IBM Plex Mono, monospace',
    });
    lbl.textContent = row.year;
    g.appendChild(lbl);

    const total = row.persianHours + row.englishHours + row.mixedHours;
    g.addEventListener('mouseenter', (e) => {
      tooltip.show(
        e,
        `<div class="viz-tooltip-title">${row.year} Podcast Split</div>
         <div class="viz-tooltip-meta">${total.toFixed(1)}h total · ${row.totalPlays} play records</div>
         <div>Persian: ${row.persianHours.toFixed(1)}h (${total > 0 ? Math.round((row.persianHours / total) * 100) : 0}%)<br/>English: ${row.englishHours.toFixed(1)}h (${total > 0 ? Math.round((row.englishHours / total) * 100) : 0}%)<br/>Mixed/unknown: ${row.mixedHours.toFixed(1)}h</div>`,
      );
    });
    g.addEventListener('mousemove', (e) => tooltip.move(e));
    g.addEventListener('mouseleave', () => tooltip.hide());
    svg.appendChild(g);
  });

  container.appendChild(svg);
}
