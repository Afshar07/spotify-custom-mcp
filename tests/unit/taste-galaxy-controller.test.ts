import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IGalaxyCluster, IGalaxyEdge, IGalaxyNode } from '../../wrapped/src/types.js';
import {
  renderTasteGalaxySvg,
  type ITooltipController,
} from '../../wrapped/src/client/visualizations.js';

type EventListenerFn = (event: unknown) => void;

class StubElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: StubElement[] = [];
  readonly listeners = new Map<string, Set<EventListenerFn>>();
  parentNode: StubElement | null = null;
  textContent = '';
  private _innerHTML = '';

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(value: string) {
    this._innerHTML = value;
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends StubElement>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends StubElement>(child: T): T {
    const idx = this.children.indexOf(child);
    if (idx === -1) {
      throw new Error('Child not found');
    }
    this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  addEventListener(type: string, fn: EventListenerFn): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: EventListenerFn): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const fns = this.listeners.get(type);
    if (!fns) return;
    for (const fn of Array.from(fns)) {
      fn({ preventDefault: () => {}, ...event });
    }
  }

  createSVGPoint(): { x: number; y: number; matrixTransform: () => { x: number; y: number } } {
    const pt = {
      x: 0,
      y: 0,
      matrixTransform: () => ({ x: pt.x, y: pt.y }),
    };
    return pt;
  }

  getScreenCTM(): { inverse: () => Record<string, never> } {
    return { inverse: () => ({}) };
  }
}

class StubWindow {
  readonly listeners = new Map<string, Set<EventListenerFn>>();

  addEventListener(type: string, fn: EventListenerFn): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: EventListenerFn): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const fns = this.listeners.get(type);
    if (!fns) return;
    for (const fn of Array.from(fns)) {
      fn(event);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function makeNode(overrides: Partial<IGalaxyNode> & { id: string; artist: string }): IGalaxyNode {
  return {
    clusterId: 0,
    clusterLabel: 'Cluster A',
    hours: 20,
    sustainedPlays: 100,
    bridgeScore: 0.1,
    peakYear: '2025',
    peakHourTehran: 21,
    topTracks: [],
    topNeighbors: [],
    ...overrides,
  };
}

function makeTooltip(): ITooltipController & {
  show: ReturnType<typeof vi.fn>;
  move: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
} {
  return {
    show: vi.fn(),
    move: vi.fn(),
    hide: vi.fn(),
  };
}

describe('Taste Galaxy in-place highlight controller', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  let stubWindow: StubWindow;

  beforeEach(() => {
    stubWindow = new StubWindow();
    (globalThis as unknown as { document: { createElementNS: (ns: string, tag: string) => StubElement } }).document = {
      createElementNS: (_ns: string, tag: string) => new StubElement(tag),
    };
    (globalThis as unknown as { window: StubWindow }).window = stubWindow;
  });

  afterEach(() => {
    (globalThis as unknown as { document: typeof originalDocument }).document = originalDocument;
    (globalThis as unknown as { window: typeof originalWindow }).window = originalWindow;
  });

  it('updates highlights in place without rebuilding the SVG or resetting dragged coordinates', () => {
    const container = new StubElement('div');
    const tooltip = makeTooltip();
    const onSelectArtist = vi.fn();

    const clusters: IGalaxyCluster[] = [
      { id: 0, label: 'Cluster A', anchorArtists: ['Alpha'], artistCount: 2, totalHours: 40, shareOfHours: 0.6 },
      { id: 1, label: 'Cluster B', anchorArtists: ['Gamma'], artistCount: 1, totalHours: 25, shareOfHours: 0.4 },
    ];
    const nodes: IGalaxyNode[] = [
      makeNode({ id: 'a1', artist: 'Alpha', clusterId: 0, hours: 25 }),
      makeNode({ id: 'a2', artist: 'Beta', clusterId: 0, hours: 15 }),
      makeNode({ id: 'b1', artist: 'Gamma', clusterId: 1, clusterLabel: 'Cluster B', hours: 25 }),
    ];
    const edges: IGalaxyEdge[] = [
      { source: 'a1', target: 'a2', coSessions: 8, pmi: 1.5, weight: 2.0 },
      { source: 'a2', target: 'b1', coSessions: 4, pmi: 0.9, weight: 1.2 },
    ];

    const controller = renderTasteGalaxySvg({
      container: container as unknown as HTMLElement,
      nodes,
      edges,
      clusters,
      activeClusterId: null,
      selectedArtistId: 'a1',
      tooltip,
      onSelectArtist,
    });

    expect(container.children.length).toBe(1);
    const svg = container.children[0]!;
    expect(svg.tagName).toBe('svg');

    // svg children: 2 orbital circles, edgeGroup, nodeGroup
    const edgeGroup = svg.children[2]!;
    const nodeGroup = svg.children[3]!;
    const [edgeA1A2, edgeA2B1] = edgeGroup.children as [StubElement, StubElement];
    const [groupA1, groupA2, groupB1] = nodeGroup.children as [StubElement, StubElement, StubElement];

    const circleOf = (g: StubElement) => g.children.find((c) => c.tagName === 'circle')!;
    const labelOf = (g: StubElement) => g.children.find((c) => c.tagName === 'text') ?? null;

    // Initial selection on a1
    expect(circleOf(groupA1).getAttribute('stroke')).toBe('#ffffff');
    expect(circleOf(groupA1).getAttribute('fill-opacity')).toBe('0.98');
    expect(circleOf(groupB1).getAttribute('stroke')).toBe('#0d121f');
    expect(edgeA1A2.getAttribute('opacity')).toBe('0.88');
    expect(edgeA2B1.getAttribute('opacity')).toBe('0.07');
    expect(groupB1.getAttribute('opacity')).toBe('0.2');

    // Drag a1 to a custom position (250, 180)
    groupA1.dispatch('pointerdown', { clientX: 100, clientY: 100 });
    stubWindow.dispatch('pointermove', { clientX: 250, clientY: 180 });
    stubWindow.dispatch('pointerup');
    expect(onSelectArtist).not.toHaveBeenCalled();

    const draggedTransform = groupA1.getAttribute('transform');
    expect(draggedTransform).toBe('translate(250, 180)');
    expect(edgeA1A2.getAttribute('x1')).toBe('250');
    expect(edgeA1A2.getAttribute('y1')).toBe('180');

    // Switch selection to b1 via setHighlight — must reuse SVG & preserve dragged position
    controller.setHighlight({ activeClusterId: null, selectedArtistId: 'b1' });

    expect(container.children[0]).toBe(svg);
    expect(groupA1.getAttribute('transform')).toBe(draggedTransform);
    expect(edgeA1A2.getAttribute('x1')).toBe('250');
    expect(edgeA1A2.getAttribute('y1')).toBe('180');

    // Verify updated selection & highlight attributes
    expect(circleOf(groupA1).getAttribute('stroke')).toBe('#0d121f');
    expect(circleOf(groupA1).getAttribute('fill-opacity')).toBe('0.85');
    expect(circleOf(groupA1).getAttribute('stroke-width')).toBe('1.4');
    expect(labelOf(groupA1)?.getAttribute('fill')).toBe('#e6e2d8');

    expect(circleOf(groupB1).getAttribute('stroke')).toBe('#ffffff');
    expect(circleOf(groupB1).getAttribute('fill-opacity')).toBe('0.98');
    expect(circleOf(groupB1).getAttribute('stroke-width')).toBe('2.4');
    expect(labelOf(groupB1)?.getAttribute('fill')).toBe('#ffffff');
    expect(labelOf(groupB1)?.getAttribute('font-weight')).toBe('600');

    expect(edgeA1A2.getAttribute('opacity')).toBe('0.07');
    expect(edgeA2B1.getAttribute('opacity')).toBe('0.88');
    expect(edgeA2B1.getAttribute('stroke')).toBe('#e5a94c');
    expect(groupA1.getAttribute('opacity')).toBe('0.2');
    expect(groupA2.getAttribute('opacity')).toBe('1');
    expect(groupB1.getAttribute('opacity')).toBe('1');

    // Filter to cluster 0 with no selected artist
    controller.setHighlight({ activeClusterId: 0, selectedArtistId: null });
    expect(groupA1.getAttribute('opacity')).toBe('1');
    expect(groupA2.getAttribute('opacity')).toBe('1');
    expect(groupB1.getAttribute('opacity')).toBe('0.18');
    expect(edgeA1A2.getAttribute('opacity')).toBe('0.45');
    expect(edgeA2B1.getAttribute('opacity')).toBe('0.45'); // incident to cluster 0 via a2
  });

  it('adds and removes small-node labels on selection when nodes.length > 26 and r < 11.5', () => {
    const container = new StubElement('div');
    const tooltip = makeTooltip();

    const clusters: IGalaxyCluster[] = [
      { id: 0, label: 'Cluster A', anchorArtists: ['Top'], artistCount: 30, totalHours: 300, shareOfHours: 1 },
    ];
    // 30 nodes: node-0 has 100h (r = 26), node-29 has 0.5h (r = 7 + sqrt(0.005)*19 ≈ 8.34 < 11.5)
    const nodes: IGalaxyNode[] = Array.from({ length: 30 }, (_, i) =>
      makeNode({
        id: `n-${i}`,
        artist: i === 29 ? 'Tiny Obscure Artist Name Over Twenty Chars' : `Artist ${i}`,
        hours: i === 0 ? 100 : i === 29 ? 0.5 : 30,
      }),
    );

    const controller = renderTasteGalaxySvg({
      container: container as unknown as HTMLElement,
      nodes,
      edges: [],
      clusters,
      activeClusterId: null,
      selectedArtistId: 'n-0',
      tooltip,
      onSelectArtist: vi.fn(),
    });

    const svg = container.children[0]!;
    const nodeGroup = svg.children[3]!;
    const smallGroup = nodeGroup.children[29]!;

    // Initially unselected small node has no <text> label
    expect(smallGroup.children.find((c) => c.tagName === 'text')).toBeUndefined();

    // Selecting small node creates its label with selected styles
    controller.setHighlight({ activeClusterId: null, selectedArtistId: 'n-29' });
    const label = smallGroup.children.find((c) => c.tagName === 'text');
    expect(label).toBeDefined();
    expect(label!.getAttribute('fill')).toBe('#ffffff');
    expect(label!.getAttribute('font-size')).toBe('11.5');
    expect(label!.getAttribute('font-weight')).toBe('600');
    expect(label!.textContent).toBe('Tiny Obscure Artis…');

    // Deselecting small node removes its label
    controller.setHighlight({ activeClusterId: null, selectedArtistId: null });
    expect(smallGroup.children.find((c) => c.tagName === 'text')).toBeUndefined();
  });

  it('returns a no-op controller for an empty graph and clears container on destroy', () => {
    const container = new StubElement('div');
    const tooltip = makeTooltip();

    const controller = renderTasteGalaxySvg({
      container: container as unknown as HTMLElement,
      nodes: [],
      edges: [],
      clusters: [],
      activeClusterId: null,
      selectedArtistId: null,
      tooltip,
      onSelectArtist: vi.fn(),
    });

    expect(container.innerHTML).toContain('Not enough co-listening session pairs');
    expect(() =>
      controller.setHighlight({ activeClusterId: 0, selectedArtistId: 'missing' }),
    ).not.toThrow();

    controller.destroy();
    expect(tooltip.hide).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toBe('');
  });

  it('cleans up an interrupted pointer gesture and ignores unrelated pointers without selecting', () => {
    const container = new StubElement('div');
    const tooltip = makeTooltip();
    const onSelectArtist = vi.fn();
    renderTasteGalaxySvg({
      container: container as unknown as HTMLElement,
      nodes: [makeNode({ id: 'a1', artist: 'Alpha' }), makeNode({ id: 'a2', artist: 'Beta' })],
      edges: [],
      clusters: [{ id: 0, label: 'Cluster A', anchorArtists: ['Alpha'], artistCount: 2, totalHours: 40, shareOfHours: 1 }],
      activeClusterId: null,
      selectedArtistId: null,
      tooltip,
      onSelectArtist,
    });
    const [first, second] = container.children[0]!.children[3]!.children as [StubElement, StubElement];
    const before = first.getAttribute('transform');
    first.dispatch('pointerdown', { pointerId: 1 });
    second.dispatch('pointerdown', { pointerId: 2, isPrimary: false });
    stubWindow.dispatch('pointermove', { pointerId: 2, clientX: 300, clientY: 200 });
    stubWindow.dispatch('pointerup', { pointerId: 2 });
    expect(first.getAttribute('transform')).toBe(before);
    expect(first.getAttribute('cursor')).toBe('grabbing');
    expect(stubWindow.listenerCount('pointerup')).toBe(1);
    expect(onSelectArtist).not.toHaveBeenCalled();

    stubWindow.dispatch('pointercancel', { pointerId: 1 });
    expect(first.getAttribute('cursor')).toBe('grab');
    expect(stubWindow.listenerCount('pointermove')).toBe(0);
    expect(stubWindow.listenerCount('pointerup')).toBe(0);
    expect(stubWindow.listenerCount('pointercancel')).toBe(0);
    expect(tooltip.hide).toHaveBeenCalledTimes(1);
    expect(onSelectArtist).not.toHaveBeenCalled();

    second.dispatch('pointerdown', { pointerId: 3 });
    stubWindow.dispatch('pointerup', { pointerId: 3 });
    expect(onSelectArtist).toHaveBeenCalledExactlyOnceWith('a2');
  });

  it('clears the container and detaches active window drag listeners on destroy', () => {
    const container = new StubElement('div');
    const tooltip = makeTooltip();
    const onSelectArtist = vi.fn();

    const clusters: IGalaxyCluster[] = [
      { id: 0, label: 'Cluster A', anchorArtists: ['Alpha'], artistCount: 1, totalHours: 20, shareOfHours: 1 },
    ];
    const nodes: IGalaxyNode[] = [makeNode({ id: 'a1', artist: 'Alpha', hours: 20 })];

    const controller = renderTasteGalaxySvg({
      container: container as unknown as HTMLElement,
      nodes,
      edges: [],
      clusters,
      activeClusterId: null,
      selectedArtistId: null,
      tooltip,
      onSelectArtist,
    });

    const svg = container.children[0]!;
    const nodeGroup = svg.children[3]!;
    const groupA1 = nodeGroup.children[0]!;

    // Start dragging a1 without releasing pointerup
    groupA1.dispatch('pointerdown', { clientX: 50, clientY: 50 });
    expect(stubWindow.listenerCount('pointermove')).toBe(1);
    expect(stubWindow.listenerCount('pointerup')).toBe(1);
    expect(stubWindow.listenerCount('pointercancel')).toBe(1);

    // Destroy while drag is active (e.g. story reload during drag)
    controller.destroy();

    expect(stubWindow.listenerCount('pointermove')).toBe(0);
    expect(stubWindow.listenerCount('pointerup')).toBe(0);
    expect(stubWindow.listenerCount('pointercancel')).toBe(0);
    expect(tooltip.hide).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toBe('');
    expect(container.children.length).toBe(0);
    expect(onSelectArtist).not.toHaveBeenCalled();

    // Subsequent setHighlight and destroy calls are safe no-ops
    expect(() =>
      controller.setHighlight({ activeClusterId: 0, selectedArtistId: 'a1' }),
    ).not.toThrow();
    expect(() => controller.destroy()).not.toThrow();
  });
});
