// Main interactive editorial controller for "Your Soundtrack: The Evolution of My Listening Taste".
// Supports automatic local-disk story loading, Sample Preview transparency,
// and 100% in-browser computation of Amir's 14 Spotify & Observer files.

import type {
  IGalaxyNode,
  IMusicalEra,
  IWrappedStoryPayload,
} from '../types.js';
import {
  buildWrappedStory,
  parseUploadedListeningFiles,
  type IInputTextFile,
} from '../wrapped-engine.js';
import {
  buildSparklineSvgHtml,
  CLUSTER_PALETTE,
  renderErasTimelineSvg,
  renderListeningClockSvg,
  renderPodcastYearlySvg,
  renderShuffleScatterSvg,
  renderTasteGalaxySvg,
  RIVER_PALETTE,
  type ITasteGalaxyController,
  type ITooltipController,
  type TClockVizMode,
} from './visualizations.js';

interface IAppState {
  story: IWrappedStoryPayload | null;
  serverStory: IWrappedStoryPayload | null;
  selectedEraId: string | null;
  activeClusterId: number | null;
  selectedArtistId: string | null;
  galaxyController: ITasteGalaxyController | null;
  clockMode: TClockVizMode;
  selectedHour: number;
  forgottenTab: 'tracks' | 'artists' | 'rediscoveries';
}

const state: IAppState = {
  story: null,
  serverStory: null,
  selectedEraId: null,
  activeClusterId: null,
  selectedArtistId: null,
  galaxyController: null,
  clockMode: 'music_podcast',
  selectedHour: 22,
  forgottenTab: 'tracks',
};

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtHours(h: number): string {
  return h >= 100 ? `${Math.round(h).toLocaleString('en-US')}h` : `${h.toFixed(1)}h`;
}

function fmtPct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

function fmtHourTehran(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  return `${String(h).padStart(2, '0')}:00`;
}

function createTooltipController(): ITooltipController {
  const el = document.getElementById('viz-tooltip') as HTMLElement;
  const position = (clientX: number, clientY: number) => {
    const pad = 16;
    const rect = el.getBoundingClientRect();
    let left = clientX + pad;
    let top = clientY + pad;
    if (left + rect.width > window.innerWidth - 12) {
      left = Math.max(12, clientX - rect.width - pad);
    }
    if (top + rect.height > window.innerHeight - 12) {
      top = Math.max(12, clientY - rect.height - pad);
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };
  return {
    show(evt, html) {
      el.innerHTML = html;
      el.hidden = false;
      if ('clientX' in evt) {
        position(evt.clientX, evt.clientY);
      }
    },
    move(evt) {
      if (!el.hidden) position(evt.clientX, evt.clientY);
    },
    hide() {
      el.hidden = true;
    },
  };
}

const tooltip = createTooltipController();

// ============================================================================
// CHAPTER RENDERERS
// ============================================================================

function renderCoverHtml(story: IWrappedStoryPayload): string {
  const { integrity, eras, podcasts } = story;
  const isReal = integrity.datasetMode !== 'sample_preview';
  const spanText =
    integrity.dateMinIso && integrity.dateMaxIso
      ? `${integrity.dateMinIso.slice(0, 4)} – ${integrity.dateMaxIso.slice(0, 4)}`
      : 'Archive';

  const gapNote =
    integrity.coverageGaps.length > 0
      ? integrity.coverageGaps
          .map((g) => `${g.startIso} to ${g.endIso} (${g.days} days unrecorded)`)
          .join('; ')
      : 'No unrecorded gaps >= 21 days detected';

  return `
    <section class="chapter chapter-cover" id="cover">
      <div class="chapter-inner">
        <div class="provenance-strip ${isReal ? 'is-real' : ''}">
          <div class="provenance-copy">
            <strong>${isReal ? 'Local Listening Archive' : 'Sample Preview Mode'}</strong> —
            ${esc(integrity.datasetLabel)}
            ${
              !isReal
                ? ' Drop your 14 exported Spotify &amp; Observer files locally to recompute every chapter with your own listening history.'
                : ''
            }
          </div>
          <button type="button" class="btn-outline" data-action="open-loader">
            ${isReal ? 'Load Different Files' : 'Load Your Listening Files'}
          </button>
        </div>

        <div class="cover-grid">
          <div>
            <p class="kicker">DIGITAL MONOGRAPH · ${esc(spanText)} · ASIA/TEHRAN</p>
            <h1 class="display-xl">
              Your Soundtrack<br />
              <span class="display-italic">The Evolution of My Listening Taste</span>
            </h1>
            <p class="lead">
              Your story spans ${fmtHours(integrity.totalMusicHours + integrity.totalPodcastHours)}
              across ${fmtNum(integrity.totalMusicPlays + integrity.totalPodcastPlays)} recorded
              play records. See how your favorite artists changed, what you play together, when you listen,
              shuffle reflexes, dormant favorites, bilingual podcasts, and unexpected patterns hidden
              inside the timeline.
            </p>
            <div class="cover-cta-row">
              <a href="#chapter-eras" class="btn-solid">Begin Chapter 01</a>
              <button type="button" class="btn-outline" data-action="open-loader">
                Load Local Spotify &amp; Observer Files
              </button>
            </div>
          </div>

          <aside class="integrity-card" aria-label="Dataset provenance and integrity">
            <p class="kicker">PROVENANCE &amp; INTEGRITY LEDGER</p>
            <dl class="integrity-dl">
              <div class="integrity-row">
                <dt>Date span</dt>
                <dd>${esc(integrity.dateMinIso ?? '—')} → ${esc(integrity.dateMaxIso ?? '—')}</dd>
              </div>
              <div class="integrity-row">
                <dt>Archive plays (music / podcast)</dt>
                <dd>${fmtNum(integrity.archiveMusicPlays)} / ${fmtNum(integrity.archivePodcastPlays)}</dd>
              </div>
              <div class="integrity-row">
                <dt>Observer plays (music / podcast)</dt>
                <dd>${fmtNum(integrity.observerMusicPlays)} / ${fmtNum(integrity.observerPodcastPlays)}</dd>
              </div>
              <div class="integrity-row">
                <dt>Archive/Observer overlaps deduplicated</dt>
                <dd>${fmtNum(integrity.overlapDeduplicatedCount)}</dd>
              </div>
              <div class="integrity-row">
                <dt>Detected musical eras</dt>
                <dd>${eras.detectedEras.length} eras · ${podcasts.uniqueShows} podcast shows</dd>
              </div>
              <div class="integrity-row">
                <dt>Coverage gaps (&ge;21d)</dt>
                <dd>${integrity.coverageGaps.length > 0 ? `${integrity.coverageGaps.length} flagged` : 'None'}</dd>
              </div>
            </dl>
          </aside>
        </div>

        <div class="cover-kpis">
          <div class="kpi-cell">
            <span class="kpi-value">${fmtHours(integrity.totalMusicHours)}</span>
            <span class="kpi-label">Music Listened</span>
            <span class="kpi-sub">${fmtNum(integrity.totalMusicPlays)} plays across ${fmtNum(integrity.uniqueTracks)} tracks</span>
          </div>
          <div class="kpi-cell">
            <span class="kpi-value">${fmtNum(integrity.uniqueArtists)}</span>
            <span class="kpi-label">Unique Artists</span>
            <span class="kpi-sub">${eras.detectedEras.length} distinct taste eras detected</span>
          </div>
          <div class="kpi-cell">
            <span class="kpi-value">${fmtHours(integrity.totalPodcastHours)}</span>
            <span class="kpi-label">Podcasts Listened</span>
            <span class="kpi-sub">${fmtPct(podcasts.languageSplit.persianShare)} Persian · ${fmtPct(podcasts.languageSplit.englishShare)} English (est.)</span>
          </div>
          <div class="kpi-cell">
            <span class="kpi-value">${fmtNum(integrity.activeDays)}</span>
            <span class="kpi-label">Recorded Listening Days</span>
            <span class="kpi-sub">All hours localized to Asia/Tehran</span>
          </div>
        </div>

        <details class="evidence-details">
          <summary>Inspect Data Integrity &amp; Playback Definitions</summary>
          <div class="evidence-body">
            <p>${esc(integrity.playbackDefinitionNote)}</p>
            <p><strong>Coverage gaps:</strong> ${esc(gapNote)}.</p>
            <p><strong>Files ingested (${integrity.filesLoaded.length}):</strong> ${esc(integrity.filesLoaded.join(', '))}</p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderEraDossierHtml(era: IMusicalEra): string {
  const artistItems = era.dominantArtists
    .slice(0, 5)
    .map(
      (a) =>
        `<li><span>${esc(a.artist)}</span><span class="tabular">${a.hours.toFixed(1)}h · ${fmtPct(a.share)}</span></li>`,
    )
    .join('');

  const trackItems = era.signatureTracks
    .slice(0, 5)
    .map(
      (t) =>
        `<li><span>${esc(t.title)} <span class="track-secondary">— ${esc(t.artist)}</span></span><span class="tabular">${t.plays} plays</span></li>`,
    )
    .join('');

  return `
    <div class="obs-interp-pair">
      <div>
        <p class="era-range">ERA 0${era.index + 1} · ${esc(era.startMonth)} → ${esc(era.endMonth)} (${era.monthCount} months)</p>
        <h3 class="display-md">${esc(era.title)}</h3>
      </div>
      <div class="obs-block">
        <h4>Observed Evidence</h4>
        <p>${esc(era.observation)}</p>
      </div>
      <div class="interp-block">
        <h4>Careful Interpretation</h4>
        <p>${esc(era.interpretation)}</p>
      </div>
      <div class="era-meta">
        ${era.totalHours.toFixed(1)}h listened · ${fmtNum(era.playCount)} plays · ${fmtNum(era.uniqueArtists)} unique artists · Top-3 concentration ${fmtPct(era.concentrationTop3)} · Shuffle share ${fmtPct(era.shuffleRate)}
      </div>
    </div>
    <div>
      <div>
        <p class="kicker">DOMINANT ARTISTS IN THIS ERA</p>
        <ul class="mini-list">${artistItems || '<li>No artists recorded</li>'}</ul>
      </div>
      <div style="margin-top: 24px;">
        <p class="kicker">SIGNATURE TRACKS</p>
        <ul class="mini-list">${trackItems || '<li>No signature tracks recorded</li>'}</ul>
      </div>
    </div>
  `;
}

function renderErasChapterHtml(story: IWrappedStoryPayload): string {
  const { detectedEras, topRiverArtists } = story.eras;
  const selected =
    detectedEras.find((e) => e.id === state.selectedEraId) ?? detectedEras[0] ?? null;

  const legendItems = topRiverArtists
    .slice(0, 6)
    .map(
      (artist, i) =>
        `<span class="legend-item"><span class="legend-swatch" style="background:${RIVER_PALETTE[i]}"></span>${esc(artist)}</span>`,
    )
    .join('');

  const eraCards = detectedEras
    .map((era) => {
      const isSel = selected && era.id === selected.id;
      return `
        <button type="button" class="era-card ${isSel ? 'is-selected' : ''}" data-era-id="${esc(era.id)}">
          <div class="era-range">ERA 0${era.index + 1} · ${esc(era.startMonth)} – ${esc(era.endMonth)}</div>
          <h3 class="era-title">${esc(era.title)}</h3>
          <div class="era-meta">${era.totalHours.toFixed(1)}h · ${fmtNum(era.uniqueArtists)} artists · Top-3 ${fmtPct(era.concentrationTop3)}</div>
        </button>
      `;
    })
    .join('');

  return `
    <section class="chapter chapter-eras" id="chapter-eras">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 01 · LONGITUDINAL TIMELINE</p>
            <h2 class="display-lg">My Musical Eras</h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Your taste doesn’t reset on January 1. These eras begin whenever the artists you spent time with changed noticeably. Striped areas show missing records, not days you stopped listening.
            </p>
          </div>
        </header>

        <div class="eras-timeline-card">
          <div class="viz-frame" id="eras-timeline-svg"></div>
          <div class="viz-caption">
            <div class="legend-row">
              ${legendItems}
              <span class="legend-item"><span class="legend-swatch" style="background:${RIVER_PALETTE[6]}"></span>Other artists</span>
              <span class="legend-item"><span class="legend-swatch-hatch"></span>Unrecorded coverage gap</span>
            </div>
            <span>Select a month for details · Select an era to explore</span>
          </div>
        </div>

        <div class="eras-rail" id="eras-rail">${eraCards}</div>

        <div class="era-dossier" id="era-dossier">
          ${selected ? renderEraDossierHtml(selected) : '<p>No eras detected in this dataset.</p>'}
        </div>

        <details class="evidence-details">
          <summary>Inspect Era Detection Methodology &amp; Coverage Caveats</summary>
          <div class="evidence-body">
            <p>
              Each active month is represented as a probability vector of sustained listening hours
              across artists. Rolling 3-month windows before and after every candidate boundary are
              compared via Jensen–Shannon divergence; peaks exceeding the adaptive shift threshold
              create a new era without manually hardcoding dates or inventing genre labels.
            </p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderGalaxyDossierHtml(story: IWrappedStoryPayload, node: IGalaxyNode | null): string {
  if (!node) {
    const clusterRows = story.galaxy.clusters
      .map((c, idx) => {
        const color = CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length]!;
        return `
          <div class="cluster-bar-item">
            <div class="cluster-bar-head">
              <span>${esc(c.label)}</span>
              <span class="tabular">${fmtPct(c.shareOfHours)} · ${c.artistCount} artists</span>
            </div>
            <div class="cluster-bar-track">
              <div class="cluster-bar-fill" style="width:${Math.max(4, Math.round(c.shareOfHours * 100))}%; background:${color};"></div>
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <p class="kicker">CONSTELLATION INDEX</p>
      <h3 class="display-sm">Click any artist node</h3>
      <p class="galaxy-dossier-empty" style="margin-top:10px;">
        Nodes are sized by listening hours and linked only when two artists actually appeared
        together inside the same listening sessions (positive PMI). Dashed outer halos mark
        cross-cluster bridge artists. Drag nodes to rearrange.
      </p>
      <div class="cluster-bar-list">${clusterRows}</div>
    `;
  }

  const tracksHtml = node.topTracks
    .map(
      (t) =>
        `<li><span>${esc(t.title)}</span><span class="tabular">${t.plays} plays · ${t.hours.toFixed(1)}h</span></li>`,
    )
    .join('');

  const neighborsHtml = node.topNeighbors
    .map(
      (nb) =>
        `<li><span>${esc(nb.artist)}</span><span class="tabular">${nb.coSessions} sessions · PMI ${nb.pmi.toFixed(2)}</span></li>`,
    )
    .join('');

  return `
    <p class="kicker">ARTIST DOSSIER · ${esc(node.clusterLabel)}</p>
    <h3 class="display-md">${esc(node.artist)}</h3>
    <div class="integrity-dl" style="margin-top:12px;">
      <div class="integrity-row">
        <dt>Total listened</dt>
        <dd>${node.hours.toFixed(1)}h (${fmtNum(node.sustainedPlays)} sustained plays)</dd>
      </div>
      <div class="integrity-row">
        <dt>Peak year &amp; Tehran hour</dt>
        <dd>${esc(node.peakYear)} · ${fmtHourTehran(node.peakHourTehran)}</dd>
      </div>
      <div class="integrity-row">
        <dt>Cross-cluster bridge ratio</dt>
        <dd>${fmtPct(node.bridgeScore)} of co-listening outside home cluster</dd>
      </div>
    </div>

    <div style="margin-top:22px;">
      <p class="kicker">MOST-PLAYED TRACKS</p>
      <ul class="mini-list">${tracksHtml || '<li>No tracks available</li>'}</ul>
    </div>

    <div style="margin-top:22px;">
      <p class="kicker">STRONGEST CO-LISTENING PARTNERS</p>
      <ul class="mini-list">${neighborsHtml || '<li>Isolated node</li>'}</ul>
    </div>
  `;
}

function renderGalaxyChapterHtml(story: IWrappedStoryPayload): string {
  const clusterButtons = [
    `<button type="button" class="seg-btn ${state.activeClusterId === null ? 'is-active' : ''}" data-cluster="all" style="--seg-active-bg:#e5a94c;--seg-active-ink:#0d121f;">All Clusters (${story.galaxy.nodes.length})</button>`,
    ...story.galaxy.clusters.map((c, idx) => {
      const color = CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length]!;
      const active = state.activeClusterId === c.id;
      return `<button type="button" class="seg-btn ${active ? 'is-active' : ''}" data-cluster="${c.id}" style="--seg-active-bg:${color};--seg-active-ink:#0d121f;">${esc(c.anchorArtists.slice(0, 2).join(' · '))}</button>`;
    }),
  ].join('');

  const selectedNode =
    story.galaxy.nodes.find((n) => n.id === state.selectedArtistId) ?? null;

  return `
    <section class="chapter chapter-galaxy" id="chapter-galaxy">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 02 · CO-LISTENING TOPOLOGY</p>
            <h2 class="display-lg">Taste Galaxy</h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Every edge in this constellation reflects real co-occurrence inside your listening
              sessions—not external genre tags. Clusters are named transparently by their anchor
              artists rather than invented labels.
            </p>
          </div>
        </header>

        <div class="galaxy-controls">
          <div class="segmented-bar" id="galaxy-cluster-bar">${clusterButtons}</div>
          <span class="tabular" style="font-size:0.8rem; color:var(--galaxy-muted);">
            ${story.galaxy.nodes.length} artists · ${story.galaxy.edges.length} co-listening edges
          </span>
        </div>

        <div class="galaxy-layout">
          <div class="galaxy-stage">
            <div class="viz-frame" id="galaxy-svg"></div>
            <div class="viz-caption">
              <span>Dashed halo = cross-cluster bridge artist</span>
              <span>Select an artist to see the artists you played alongside them · Drag to explore</span>
            </div>
          </div>

          <aside class="galaxy-dossier" id="galaxy-dossier">
            ${renderGalaxyDossierHtml(story, selectedNode)}
          </aside>
        </div>

        <details class="evidence-details">
          <summary>Inspect Co-Listening Graph &amp; Clustering Formula</summary>
          <div class="evidence-body">
            <p>
              Music co-listening sessions are reconstructed from sustained records using a 30-minute inactivity gap. Artist pairs co-occurring in at least 3 distinct sessions
              with positive Pointwise Mutual Information (PMI) are connected. Communities are found
              via deterministic weighted label propagation and labeled strictly by their top anchor
              artists.
            </p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderClockDetailHtml(story: IWrappedStoryPayload, hour: number): string {
  const bin = story.clock.hourlyBins[hour] ?? story.clock.hourlyBins[0]!;
  const nextHour = fmtHourTehran((hour + 1) % 24);
  const artistRows = bin.topArtists
    .map(
      (a) =>
        `<li><span>${esc(a.artist)}</span><span class="tabular">${a.lift.toFixed(1)}× lift · ${a.plays} plays</span></li>`,
    )
    .join('');
  const showRows = bin.topShows
    .map(
      (s) =>
        `<li><span class="${/[\u0600-\u06FF]/.test(s.show) ? 'rtl-term' : ''}">${esc(s.show)}</span><span class="tabular">${s.hours.toFixed(1)}h</span></li>`,
    )
    .join('');

  return `
    <div class="clock-summary-grid">
      <div>
        <p class="kicker">PEAK MUSIC HOUR</p>
        <div class="display-md" style="margin:0; color:#d8a24a;">${fmtHourTehran(story.clock.peakMusicHour)}</div>
      </div>
      <div>
        <p class="kicker">NIGHT OWL SHARE (22–04)</p>
        <div class="display-md" style="margin:0;">${fmtPct(story.clock.nightOwlShare)}</div>
      </div>
    </div>

    <p class="kicker">SELECTED WINDOW · ASIA/TEHRAN</p>
    <h3 class="display-md">${bin.label} – ${nextHour}</h3>
    <div class="integrity-dl" style="margin-top:10px;">
      <div class="integrity-row">
        <dt>Music listened</dt>
        <dd>${bin.musicHours.toFixed(1)}h (${fmtNum(bin.musicPlays)} plays)</dd>
      </div>
      <div class="integrity-row">
        <dt>Podcasts listened</dt>
        <dd>${bin.podcastHours.toFixed(1)}h (${fmtNum(bin.podcastPlays)} plays)</dd>
      </div>
      <div class="integrity-row">
        <dt>Iran weekday vs Thu/Fri weekend</dt>
        <dd>${bin.weekdayMusicHours.toFixed(1)}h vs ${bin.weekendMusicHours.toFixed(1)}h</dd>
      </div>
      <div class="integrity-row">
        <dt>Early skip rate in this hour</dt>
        <dd>${fmtPct(bin.skipRate)}</dd>
      </div>
    </div>

    <div style="margin-top:22px;">
      <p class="kicker">SIGNATURE ARTISTS AT THIS HOUR (CIRCADIAN LIFT)</p>
      <ul class="mini-list">${artistRows || '<li>No single artist strongly over-indexed in this hour</li>'}</ul>
    </div>

    ${
      showRows
        ? `<div style="margin-top:20px;"><p class="kicker">PODCASTS AT THIS HOUR</p><ul class="mini-list">${showRows}</ul></div>`
        : ''
    }
  `;
}

function renderClockChapterHtml(story: IWrappedStoryPayload): string {
  const modes: Array<{ id: TClockVizMode; label: string }> = [
    { id: 'music_podcast', label: 'Music & Podcasts' },
    { id: 'weekday_weekend', label: 'Weekday vs Thu/Fri Weekend' },
    { id: 'skip_rate', label: 'Skip Rate by Hour' },
  ];
  const modeButtons = modes
    .map(
      (m) =>
        `<button type="button" class="seg-btn ${state.clockMode === m.id ? 'is-active' : ''}" data-clock-mode="${m.id}" style="--seg-active-bg:#d8a24a;--seg-active-ink:#141923;">${m.label}</button>`,
    )
    .join('');

  return `
    <section class="chapter chapter-clock" id="chapter-clock">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 03 · CIRCADIAN RHYTHM</p>
            <h2 class="display-lg">My Listening Clock <span class="display-italic">(Tehran Time)</span></h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Every timestamp is converted to <code>Asia/Tehran</code> local time using historical
              IANA rules—revealing when podcasts take over the dial, how Iranian Thursday/Friday
              weekends shift your rhythm, and which artists belong exclusively to midnight.
            </p>
          </div>
        </header>

        <div style="margin-bottom:26px;">
          <div class="segmented-bar" id="clock-mode-bar">${modeButtons}</div>
        </div>

        <div class="clock-layout">
          <div class="clock-stage">
            <div id="clock-svg"></div>
            <div class="viz-caption" style="justify-content:center;">
              <div class="legend-row" id="clock-legend">
                <span class="legend-item"><span class="legend-swatch" style="background:#d8a24a"></span>Music</span>
                <span class="legend-item"><span class="legend-swatch" style="background:#4fb0a6"></span>Podcasts</span>
              </div>
            </div>
          </div>

          <aside class="clock-panel" id="clock-detail-panel">
            ${renderClockDetailHtml(story, state.selectedHour)}
          </aside>
        </div>

        <details class="evidence-details">
          <summary>Inspect Timezone &amp; Circadian Lift Definitions</summary>
          <div class="evidence-body">
            <p>${esc(story.clock.tehranTimezoneNote)}</p>
            <p>
              Circadian lift measures how much more likely an artist is to play in a given hour
              compared to their overall share across the full 24-hour clock.
            </p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderShuffleChapterHtml(story: IWrappedStoryPayload): string {
  const sp = story.shuffleParadox;

  const stoppersRows = sp.topSkipStoppers
    .slice(0, 7)
    .map(
      (a) =>
        `<li><span>${esc(a.artist)} <span class="track-secondary">(${a.shuffleExposedPlays} shuffle plays)</span></span><span class="tabular" style="color:#1f6b4e; font-weight:600;">${fmtPct(a.shuffleHoldRate)} held</span></li>`,
    )
    .join('');

  const skippedRows = sp.mostSkippedInShuffle
    .slice(0, 7)
    .map(
      (a) =>
        `<li><span>${esc(a.artist)} <span class="track-secondary">(${a.shuffleExposedPlays} shuffle plays)</span></span><span class="tabular" style="color:#b5352a; font-weight:600;">${fmtPct(a.shuffleSkipRate)} skipped</span></li>`,
    )
    .join('');

  return `
    <section class="chapter chapter-shuffle" id="chapter-shuffle">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 04 · ATTENTION &amp; RESISTANCE</p>
            <h2 class="display-lg">The Shuffle Paradox</h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Shuffle exposes you to tracks you didn’t actively choose—making it the cleanest natural
              experiment in your library. Who makes your thumb pause on the skip button, and how
              often do rapid skip streaks break out?
            </p>
          </div>
        </header>

        <div class="shuffle-kpis">
          <div class="stat-card">
            <div class="stat-num" style="color:#1f6b4e;">${fmtPct(sp.shuffleHoldRate)}</div>
            <div class="stat-lbl">Shuffle Hold Rate</div>
            <div class="stat-detail">vs ${fmtPct(sp.nonShuffleHoldRate)} when playing intentionally</div>
          </div>
          <div class="stat-card">
            <div class="stat-num" style="color:#b5352a;">${fmtNum(sp.rapidSwitchStreaks)}</div>
            <div class="stat-lbl">Rapid-Switch Streaks</div>
            <div class="stat-detail">Longest burst: ${sp.longestSkipStreak} early skips in a row${sp.longestSkipStreakDateIso ? ` (${sp.longestSkipStreakDateIso})` : ''}</div>
          </div>
          <div class="stat-card">
            <div class="stat-num">${fmtNum(sp.sustainedCount)}</div>
            <div class="stat-lbl">Sustained Listens</div>
            <div class="stat-detail">${fmtNum(sp.explicitSkipCount)} explicit skips · ${fmtNum(sp.shuffleSkipCount)} during shuffle</div>
          </div>
          <div class="stat-card">
            <div class="stat-num">${fmtNum(sp.interruptedOrUncertainCount)}</div>
            <div class="stat-lbl">Interruptions Excluded</div>
            <div class="stat-detail">Logout, remote &amp; endplay events never counted as dislike</div>
          </div>
        </div>

        <div class="shuffle-scatter-wrap">
          <p class="kicker">SKIP-STOPPER MAP · SHUFFLE EXPOSURE VS HOLD RATE</p>
          <div class="viz-frame" id="shuffle-scatter-svg"></div>
          <div class="viz-caption">
            <div class="legend-row">
              <span class="legend-item"><span class="legend-swatch" style="background:#1f6b4e"></span>Skip-Stopper (+8% above baseline)</span>
              <span class="legend-item"><span class="legend-swatch" style="background:#b5352a"></span>Frequently Skipped in Shuffle</span>
              <span class="legend-item"><span class="legend-swatch" style="background:#7b7468"></span>Near Baseline</span>
            </div>
            <span>Larger circles mean more longer listens · Select an artist for details</span>
          </div>
        </div>

        <div class="shuffle-columns">
          <div class="shuffle-rank-box">
            <p class="kicker">ARTISTS WHO STOP YOU FROM SKIPPING</p>
            <ul class="mini-list">${stoppersRows || '<li>Insufficient shuffle exposure</li>'}</ul>
          </div>
          <div class="shuffle-rank-box">
            <p class="kicker">HIGHEST SHUFFLE SKIP RESISTANCE</p>
            <ul class="mini-list">${skippedRows || '<li>Insufficient shuffle exposure</li>'}</ul>
          </div>
        </div>

        <details class="evidence-details">
          <summary>Inspect Skip Classification &amp; Interruption Rules</summary>
          <div class="evidence-body">
            <p>${esc(sp.evidenceNote)}</p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderForgottenTableHtml(story: IWrappedStoryPayload): string {
  const { forgottenTracks, forgottenArtists, rediscoveries } = story.forgotten;

  if (state.forgottenTab === 'tracks') {
    if (forgottenTracks.length === 0) {
      return '<p style="padding:20px;">We didn’t find any older favorites with a long recorded gap in this dataset.</p>';
    }
    const rows = forgottenTracks
      .slice(0, 14)
      .map(
        (t) => `
        <tr>
          <td>
            <span class="track-primary">${esc(t.title)}</span>
            <span class="track-secondary">${esc(t.artist)}</span>
            ${t.overlapsCoverageGap ? '<span class="caveat-note">Note: Dormancy spans an unrecorded coverage gap</span>' : ''}
          </td>
          <td class="tabular">${t.sustainedPlays} plays</td>
          <td class="tabular">${t.totalHours.toFixed(1)}h</td>
          <td class="tabular">${esc(t.peakPeriod)}</td>
          <td class="tabular">${esc(t.lastPlayedIso)}</td>
          <td class="tabular" style="font-weight:600; color:#8c5a2b;">${fmtNum(t.daysDormant)} days</td>
        </tr>`,
      )
      .join('');

    return `
      <table class="ledger-table">
        <thead>
          <tr>
            <th>Track &amp; Artist</th>
            <th>Sustained Plays</th>
            <th>Hours</th>
            <th>Peak Month</th>
            <th>Last Sustained Play</th>
            <th>Dormant</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  if (state.forgottenTab === 'artists') {
    if (forgottenArtists.length === 0) {
      return '<p style="padding:20px;">No dormant favorite artists detected in this dataset.</p>';
    }
    const rows = forgottenArtists
      .slice(0, 12)
      .map(
        (a) => `
        <tr>
          <td>
            <span class="track-primary">${esc(a.artist)}</span>
            <span class="track-secondary">Signature track: ${esc(a.signatureTrack)}</span>
            ${a.overlapsCoverageGap ? '<span class="caveat-note">Includes unrecorded coverage gap</span>' : ''}
          </td>
          <td class="tabular">${a.sustainedPlays} plays</td>
          <td class="tabular">${a.totalHours.toFixed(1)}h</td>
          <td class="tabular">${esc(a.peakPeriod)}</td>
          <td class="tabular">${esc(a.lastPlayedIso)}</td>
          <td class="tabular" style="font-weight:600; color:#8c5a2b;">${fmtNum(a.daysDormant)} days</td>
        </tr>`,
      )
      .join('');

    return `
      <table class="ledger-table">
        <thead>
          <tr>
            <th>Artist &amp; Signature Track</th>
            <th>Sustained Plays</th>
            <th>Hours</th>
            <th>Peak Month</th>
            <th>Last Sustained Play</th>
            <th>Dormant</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  if (rediscoveries.length === 0) {
    return '<p style="padding:20px;">No multi-month track comebacks detected in this dataset.</p>';
  }
  const rows = rediscoveries
    .slice(0, 12)
    .map(
      (r) => `
      <tr>
        <td>
          <span class="track-primary">${esc(r.title)}</span>
          <span class="track-secondary">${esc(r.artist)}</span>
          ${r.overlapsCoverageGap ? '<span class="caveat-note">Includes unrecorded coverage gap</span>' : ''}
        </td>
        <td class="tabular" style="font-weight:600; color:#8c5a2b;">${fmtNum(r.gapDays)} days between sustained plays</td>
        <td class="tabular">${esc(r.dormantFromIso)} → ${esc(r.returnedIso)}</td>
        <td class="tabular">${r.beforePlays} before / ${r.afterPlays} after</td>
        <td>${buildSparklineSvgHtml(r.sparkline)}</td>
      </tr>`,
    )
    .join('');

  return `
    <table class="ledger-table">
      <thead>
        <tr>
          <th>Rediscovered Track</th>
          <th>Silence Gap</th>
          <th>Dormant → Returned</th>
          <th>Play Split</th>
          <th>Timeline Arc</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderForgottenChapterHtml(story: IWrappedStoryPayload): string {
  const tabs: Array<{ id: 'tracks' | 'artists' | 'rediscoveries'; label: string }> = [
    { id: 'tracks', label: `Forgotten Songs (${story.forgotten.forgottenTracks.length})` },
    { id: 'artists', label: `Forgotten Artists (${story.forgotten.forgottenArtists.length})` },
    { id: 'rediscoveries', label: `Biggest Rediscoveries (${story.forgotten.rediscoveries.length})` },
  ];
  const tabHtml = tabs
    .map(
      (t) =>
        `<button type="button" class="seg-btn ${state.forgottenTab === t.id ? 'is-active' : ''}" data-forgotten-tab="${t.id}" style="--seg-active-bg:#201a15;--seg-active-ink:#f8f5ee;">${t.label}</button>`,
    )
    .join('');

  return `
    <section class="chapter chapter-forgotten" id="chapter-forgotten">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 05 · MEMORY &amp; RETURN</p>
            <h2 class="display-lg">Forgotten Favorites <span class="display-italic">&amp; Rediscoveries</span></h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Every archive carries songs you once played relentlessly and then quietly left
              behind—alongside tracks that vanished for over a year before staging an unexpected
              comeback.
            </p>
          </div>
        </header>

        <div class="forgotten-toolbar">
          <div class="segmented-bar" id="forgotten-tab-bar">${tabHtml}</div>
          <span class="tabular" style="font-size:0.8rem; color:var(--forgotten-muted);">
            Only sustained listens counted · Coverage gaps flagged transparently
          </span>
        </div>

        <div class="ledger-table-wrap" id="forgotten-ledger">
          ${renderForgottenTableHtml(story)}
        </div>

        <details class="evidence-details">
          <summary>Inspect Dormancy &amp; Rediscovery Criteria</summary>
          <div class="evidence-body">
            <p>
              Forgotten tracks and artists require strong earlier sustained listening followed by
              at least 120 calendar days without a sustained play prior to the dataset end date.
              Rediscoveries require at least 90 days between recorded sustained listens between earlier plays and a
              sustained return of multiple listens.
            </p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderPodcastChapterHtml(story: IWrappedStoryPayload): string {
  const pod = story.podcasts;
  const faPct = Math.round(pod.languageSplit.persianShare * 100);
  const enPct = Math.round(pod.languageSplit.englishShare * 100);
  const mixedPct = Math.max(0, 100 - faPct - enPct);

  const earlyTopics = pod.earlyTopicTerms
    .slice(0, 8)
    .map(
      (t) =>
        `<li><span class="${t.script === 'persian' ? 'rtl-term' : ''}">${esc(t.term)}</span><span class="tabular">${t.count}×</span></li>`,
    )
    .join('');

  const recentTopics = pod.recentTopicTerms
    .slice(0, 8)
    .map(
      (t) =>
        `<li><span class="${t.script === 'persian' ? 'rtl-term' : ''}">${esc(t.term)}</span><span class="tabular">${t.count}×</span></li>`,
    )
    .join('');

  const showCards = pod.topShows
    .slice(0, 8)
    .map((s) => {
      const isRtl = /[\u0600-\u06FF]/.test(s.showName);
      const langLabel =
        s.language === 'persian'
          ? 'Persian (known/estimated)'
          : s.language === 'english'
            ? 'English (known/estimated)'
            : 'Mixed / unknown';
      const completionStr =
        s.estimatedCompletionRate !== null
          ? `${fmtPct(s.estimatedCompletionRate)} ≥80% duration listened`
          : 'Duration unavailable';
      return `
        <article class="show-card">
          <div>
            <p class="kicker" style="margin-bottom:6px; color:${s.language === 'persian' ? '#3fb3a8' : '#e09f4f'};">${langLabel}</p>
            <h3 class="show-card-title ${isRtl ? 'rtl-term' : ''}">${esc(s.showName)}</h3>
          </div>
          <div class="show-metrics">
            <div>
              <span class="track-secondary">Listened</span><br />
              <strong class="tabular">${s.hours.toFixed(1)}h · ${s.plays} play records</strong>
            </div>
            <div>
              <span class="track-secondary">Multi-session rate</span><br />
              <strong class="tabular">${fmtPct(s.multiSessionRate)} (${s.multiSessionEpisodes}/${s.uniqueEpisodes} ep)</strong>
            </div>
            <div>
              <span class="track-secondary">Avg recorded play length</span><br />
              <strong class="tabular">${s.avgSessionMinutes.toFixed(0)} min</strong>
            </div>
            <div>
              <span class="track-secondary">Duration coverage proxy</span><br />
              <strong class="tabular">${completionStr}</strong>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  const marathonCallout = pod.longestMultiSessionEpisode
    ? `Longest multi-session episode: <strong class="${/[\u0600-\u06FF]/.test(pod.longestMultiSessionEpisode.episodeTitle) ? 'rtl-term' : ''}">${esc(pod.longestMultiSessionEpisode.episodeTitle)}</strong> (${esc(pod.longestMultiSessionEpisode.showName)}) — resumed across <span class="tabular">${pod.longestMultiSessionEpisode.sessionCount}</span> sessions (${pod.longestMultiSessionEpisode.totalMinutes} min total).`
    : 'Multi-session resumption tracks episodes returned to across multiple separate listening windows.';

  return `
    <section class="chapter chapter-podcasts" id="chapter-podcasts">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 06 · SPOKEN WORD &amp; BILINGUAL VOICE</p>
            <h2 class="display-lg">Podcast Personality</h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Tracing your spoken-word curiosity across Persian and English shows, how often
              long-form episodes stretch across multiple sittings, and how recurring title terms
              evolved from your earlier years to your latest sessions.
            </p>
          </div>
        </header>

        <div class="podcast-top-grid">
          <div class="podcast-panel">
            <p class="kicker">PODCAST LANGUAGE ESTIMATES</p>
            <div class="display-md" style="margin:0;">
              ${faPct}% Persian · ${enPct}% English · ${mixedPct}% mixed/unknown
            </div>
            <div class="bilingual-bar" aria-label="Persian versus English listening hours ratio">
              <div class="bilingual-seg-fa" style="width:${faPct}%"></div>
              <div class="bilingual-seg-en" style="width:${enPct}%"></div>
              <div class="bilingual-seg-mixed" style="width:${mixedPct}%"></div>
            </div>
            <div class="bilingual-stats tabular">
              <span style="color:#3fb3a8;">Persian: ${pod.languageSplit.persianHours.toFixed(1)}h (${pod.languageSplit.persianPlays} plays)</span>
              <span style="color:#e09f4f;">English: ${pod.languageSplit.englishHours.toFixed(1)}h (${pod.languageSplit.englishPlays} plays)</span>
              <span>Mixed / unknown: ${pod.languageSplit.mixedHours.toFixed(1)}h</span>
            </div>

            <div style="margin-top:24px;">
              <p class="kicker">YEARLY LANGUAGE ESTIMATES</p>
              <div class="viz-frame" id="podcast-yearly-svg"></div>
            </div>
          </div>

          <div class="podcast-panel">
            <p class="kicker">MULTI-SESSION HABITS &amp; EVOLVING TITLE TERMS</p>
            <div class="display-md" style="margin:0;">
              ${fmtPct(pod.multiSessionRateOverall)} <span style="font-size:0.6em; font-weight:400; color:var(--podcast-muted);">of episodes spanned multiple sessions</span>
            </div>
            <p style="font-size:0.9rem; color:var(--podcast-muted); margin-top:12px;">
              ${marathonCallout}
            </p>

            <div class="topic-columns">
              <div>
                <p class="kicker">EARLIER EPISODE TERMS</p>
                <ul class="topic-list">${earlyTopics || '<li>Insufficient episode titles</li>'}</ul>
              </div>
              <div>
                <p class="kicker">RECENT EPISODE TERMS</p>
                <ul class="topic-list">${recentTopics || '<li>Insufficient episode titles</li>'}</ul>
              </div>
            </div>
          </div>
        </div>

        <p class="kicker">FAVORITE SHOWS DOSSIER</p>
        <div class="show-grid">${showCards || '<p>No podcast plays found in this dataset.</p>'}</div>

        <details class="evidence-details">
          <summary>Inspect Bilingual Script Detection &amp; Completion Honesty Rules</summary>
          <div class="evidence-body">
            <p>${esc(pod.evidenceNote)}</p>
          </div>
        </details>
      </div>
    </section>
  `;
}

function renderSurprisesChapterHtml(story: IWrappedStoryPayload): string {
  const cards = story.unexpectedConnections
    .map((item, idx) => {
      const ths = item.evidenceColumns.map((c) => `<th>${esc(c)}</th>`).join('');
      const trs = item.evidenceRows
        .map(
          (row) =>
            `<tr>${row
              .map((cell) => `<td class="${/[\u0600-\u06FF]/.test(cell) ? 'rtl-term' : ''}">${esc(cell)}</td>`)
              .join('')}</tr>`,
        )
        .join('');

      return `
        <article class="surprise-card">
          <div class="surprise-top">
            <div>
              <p class="kicker">FINDING 0${idx + 1} · ${esc(item.kicker)}</p>
              <h3 class="display-md" style="margin-bottom:0;">${esc(item.headline)}</h3>
            </div>
            <div class="surprise-hero">
              <div class="surprise-hero-num">${esc(item.heroMetric)}</div>
              <div class="surprise-hero-lbl">${esc(item.heroMetricLabel)}</div>
            </div>
          </div>

          <div class="surprise-body">
            <div class="obs-block">
              <h4>Observed Evidence</h4>
              <p>${esc(item.observation)}</p>
            </div>
            <div class="interp-block">
              <h4>Careful Interpretation</h4>
              <p>${esc(item.interpretation)}</p>
            </div>
          </div>

          <details class="evidence-details">
            <summary>Inspect Underlying Supporting Records (${item.evidenceRows.length} rows)</summary>
            <div class="evidence-body">
              <table class="evidence-table">
                <thead><tr>${ths}</tr></thead>
                <tbody>${trs}</tbody>
              </table>
            </div>
          </details>
        </article>
      `;
    })
    .join('');

  return `
    <section class="chapter chapter-surprises" id="chapter-surprises">
      <div class="chapter-inner">
        <header class="chapter-head">
          <div>
            <p class="kicker">CHAPTER 07 · NON-OBVIOUS PATTERNS</p>
            <h2 class="display-lg">Unexpected Connections</h2>
          </div>
          <div class="chapter-head-aside">
            <p>
              Beyond your top-played list: ${story.unexpectedConnections.length} structurally
              surprising patterns in artists you play together, the time of day you listen, tracks that survive shuffle, longer listening runs, comeback
              arcs, and instant-replay reflexes.
            </p>
          </div>
        </header>

        <div class="surprises-list">
          ${cards || '<p>Load a multi-month listening archive to mine unexpected cross-domain connections.</p>'}
        </div>
      </div>
    </section>
  `;
}

function renderColophonHtml(story: IWrappedStoryPayload): string {
  return `
    <footer class="colophon">
      <div class="colophon-inner">
        <div>
          <strong style="color:#f5f1e8; font-family:var(--font-display); font-size:1.05rem;">Your Soundtrack</strong><br />
          <span>Deterministic, standalone digital monograph · Zero external tracking · Zero invented genre or mood labels.</span>
        </div>
        <div class="tabular" style="text-align:right;">
          <div>Mode: ${esc(story.integrity.datasetMode)}</div>
          <div>Computed: ${esc(story.generatedAtIso.slice(0, 19).replace('T', ' '))} UTC</div>
        </div>
      </div>
    </footer>
  `;
}

// ============================================================================
// FULL MOUNT & INTERACTIVE WIRING
// ============================================================================

function mountVisualizations(story: IWrappedStoryPayload): void {
  const erasContainer = document.getElementById('eras-timeline-svg');
  if (erasContainer) {
    renderErasTimelineSvg({
      container: erasContainer,
      monthly: story.eras.monthlyTimeline,
      eras: story.eras.detectedEras,
      topRiverArtists: story.eras.topRiverArtists,
      selectedEraId: state.selectedEraId,
      tooltip,
      onSelectEra: (eraId) => {
        state.selectedEraId = eraId;
        updateEraSelection(story);
      },
    });
  }

  const galaxyContainer = document.getElementById('galaxy-svg');
  if (galaxyContainer) {
    state.galaxyController?.destroy();
    state.galaxyController = mountTasteGalaxy(story, galaxyContainer);
  }

  const clockContainer = document.getElementById('clock-svg');
  if (clockContainer) {
    renderListeningClockSvg({
      container: clockContainer,
      bins: story.clock.hourlyBins,
      mode: state.clockMode,
      selectedHour: state.selectedHour,
      tooltip,
      onSelectHour: (hour) => {
        state.selectedHour = hour;
        updateClockView(story);
      },
    });
  }

  const scatterContainer = document.getElementById('shuffle-scatter-svg');
  if (scatterContainer) {
    renderShuffleScatterSvg({
      container: scatterContainer,
      points: story.shuffleParadox.scatterPoints,
      avgHoldRate: story.shuffleParadox.shuffleHoldRate,
      tooltip,
    });
  }

  const podYearlyContainer = document.getElementById('podcast-yearly-svg');
  if (podYearlyContainer) {
    renderPodcastYearlySvg({
      container: podYearlyContainer,
      yearly: story.podcasts.yearlyLanguageEvolution,
      tooltip,
    });
  }
}

function updateEraSelection(story: IWrappedStoryPayload): void {
  const rail = document.getElementById('eras-rail');
  if (rail) {
    rail.querySelectorAll<HTMLButtonElement>('[data-era-id]').forEach((btn) => {
      btn.classList.toggle('is-selected', btn.dataset.eraId === state.selectedEraId);
    });
  }
  const dossier = document.getElementById('era-dossier');
  const selected = story.eras.detectedEras.find((e) => e.id === state.selectedEraId);
  if (dossier && selected) {
    dossier.innerHTML = renderEraDossierHtml(selected);
  }
  const erasContainer = document.getElementById('eras-timeline-svg');
  if (erasContainer) {
    renderErasTimelineSvg({
      container: erasContainer,
      monthly: story.eras.monthlyTimeline,
      eras: story.eras.detectedEras,
      topRiverArtists: story.eras.topRiverArtists,
      selectedEraId: state.selectedEraId,
      tooltip,
      onSelectEra: (eraId) => {
        state.selectedEraId = eraId;
        updateEraSelection(story);
      },
    });
  }
}

function mountTasteGalaxy(
  story: IWrappedStoryPayload,
  container: HTMLElement,
): ITasteGalaxyController {
  return renderTasteGalaxySvg({
    container,
    nodes: story.galaxy.nodes,
    edges: story.galaxy.edges,
    clusters: story.galaxy.clusters,
    activeClusterId: state.activeClusterId,
    selectedArtistId: state.selectedArtistId,
    tooltip,
    onSelectArtist: (nodeId) => {
      state.selectedArtistId = state.selectedArtistId === nodeId ? null : nodeId;
      updateGalaxySelection(story);
    },
  });
}

function updateGalaxySelection(story: IWrappedStoryPayload): void {
  const bar = document.getElementById('galaxy-cluster-bar');
  if (bar) {
    bar.querySelectorAll<HTMLButtonElement>('[data-cluster]').forEach((btn) => {
      const val = btn.dataset.cluster;
      const isMatch =
        (val === 'all' && state.activeClusterId === null) ||
        (val !== 'all' && Number(val) === state.activeClusterId);
      btn.classList.toggle('is-active', isMatch);
    });
  }
  const dossier = document.getElementById('galaxy-dossier');
  if (dossier) {
    const selectedNode =
      story.galaxy.nodes.find((n) => n.id === state.selectedArtistId) ?? null;
    dossier.innerHTML = renderGalaxyDossierHtml(story, selectedNode);
  }
  if (state.galaxyController) {
    state.galaxyController.setHighlight({
      activeClusterId: state.activeClusterId,
      selectedArtistId: state.selectedArtistId,
    });
  } else {
    const galaxyContainer = document.getElementById('galaxy-svg');
    if (galaxyContainer) {
      state.galaxyController = mountTasteGalaxy(story, galaxyContainer);
    }
  }
}

function updateClockView(story: IWrappedStoryPayload): void {
  const modeBar = document.getElementById('clock-mode-bar');
  if (modeBar) {
    modeBar.querySelectorAll<HTMLButtonElement>('[data-clock-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.clockMode === state.clockMode);
    });
  }
  const legend = document.getElementById('clock-legend');
  if (legend) {
    if (state.clockMode === 'music_podcast') {
      legend.innerHTML =
        '<span class="legend-item"><span class="legend-swatch" style="background:#d8a24a"></span>Music</span><span class="legend-item"><span class="legend-swatch" style="background:#4fb0a6"></span>Podcasts</span>';
    } else if (state.clockMode === 'weekday_weekend') {
      legend.innerHTML =
        '<span class="legend-item"><span class="legend-swatch" style="background:#89a3d6"></span>Sat–Wed (Iran Weekday)</span><span class="legend-item"><span class="legend-swatch" style="background:#e5a94c"></span>Thu–Fri (Iran Weekend)</span>';
    } else {
      legend.innerHTML =
        '<span class="legend-item"><span class="legend-swatch" style="background:#639b8f"></span>Lower Skip Rate (&le;30%)</span><span class="legend-item"><span class="legend-swatch" style="background:#d96c59"></span>Higher Skip Rate (&gt;30%)</span>';
    }
  }

  const clockContainer = document.getElementById('clock-svg');
  if (clockContainer) {
    renderListeningClockSvg({
      container: clockContainer,
      bins: story.clock.hourlyBins,
      mode: state.clockMode,
      selectedHour: state.selectedHour,
      tooltip,
      onSelectHour: (hour) => {
        state.selectedHour = hour;
        updateClockView(story);
      },
    });
  }

  const panel = document.getElementById('clock-detail-panel');
  if (panel) {
    panel.innerHTML = renderClockDetailHtml(story, state.selectedHour);
  }
}

function renderStory(story: IWrappedStoryPayload): void {
  state.galaxyController?.destroy();
  state.galaxyController = null;

  state.story = story;
  state.selectedEraId = story.eras.detectedEras[0]?.id ?? null;
  state.activeClusterId = null;
  state.selectedArtistId = story.galaxy.nodes[0]?.id ?? null;
  state.selectedHour = story.clock.peakMusicHour;
  state.forgottenTab = 'tracks';

  const root = document.getElementById('app-root')!;
  root.innerHTML = [
    renderCoverHtml(story),
    renderErasChapterHtml(story),
    renderGalaxyChapterHtml(story),
    renderClockChapterHtml(story),
    renderShuffleChapterHtml(story),
    renderForgottenChapterHtml(story),
    renderPodcastChapterHtml(story),
    renderSurprisesChapterHtml(story),
    renderColophonHtml(story),
  ].join('');

  // Wire chapter event listeners
  root.querySelectorAll<HTMLElement>('[data-action="open-loader"]').forEach((el) => {
    el.addEventListener('click', openLoaderModal);
  });

  const erasRail = document.getElementById('eras-rail');
  erasRail?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-era-id]');
    if (!btn || !btn.dataset.eraId) return;
    state.selectedEraId = btn.dataset.eraId;
    updateEraSelection(story);
  });

  const galaxyBar = document.getElementById('galaxy-cluster-bar');
  galaxyBar?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-cluster]');
    if (!btn) return;
    const raw = btn.dataset.cluster;
    state.activeClusterId = raw === 'all' ? null : Number(raw);
    updateGalaxySelection(story);
  });

  const clockBar = document.getElementById('clock-mode-bar');
  clockBar?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-clock-mode]');
    if (!btn || !btn.dataset.clockMode) return;
    state.clockMode = btn.dataset.clockMode as TClockVizMode;
    updateClockView(story);
  });

  const forgottenBar = document.getElementById('forgotten-tab-bar');
  forgottenBar?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-forgotten-tab]');
    if (!btn || !btn.dataset.forgottenTab) return;
    state.forgottenTab = btn.dataset.forgottenTab as 'tracks' | 'artists' | 'rediscoveries';
    forgottenBar.querySelectorAll<HTMLButtonElement>('[data-forgotten-tab]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.forgottenTab === state.forgottenTab);
    });
    const ledger = document.getElementById('forgotten-ledger');
    if (ledger) ledger.innerHTML = renderForgottenTableHtml(story);
  });

  mountVisualizations(story);
  updateScrollProgress();
}

// ============================================================================
// LOCAL IN-BROWSER FILE LOADER MODAL
// ============================================================================

function openLoaderModal(): void {
  const modal = document.getElementById('loader-modal');
  if (modal) modal.hidden = false;
}

function closeLoaderModal(): void {
  const modal = document.getElementById('loader-modal');
  if (modal) modal.hidden = true;
}

async function processLocalFiles(fileList: FileList | File[]): Promise<void> {
  const statusEl = document.getElementById('loader-status')!;
  const files = Array.from(fileList).filter((f) => /\.(txt|tsv|json)$/i.test(f.name));

  if (files.length === 0) {
    statusEl.hidden = false;
    statusEl.textContent =
      'No supported .txt, .tsv, or .json listening history files were found in your selection.';
    return;
  }

  statusEl.hidden = false;
  statusEl.textContent = `Reading ${files.length} local files…`;

  try {
    const inputFiles: IInputTextFile[] = [];
    for (const f of files) {
      const text = await f.text();
      inputFiles.push({ name: f.name, content: text });
    }

    statusEl.textContent = `Parsing ${inputFiles.length} files & deduplicating Archive/Observer overlap…`;
    await new Promise((r) => setTimeout(r, 20));

    const parsed = parseUploadedListeningFiles(inputFiles);
    const totalRecords = parsed.music.length + parsed.podcast.length;
    if (totalRecords === 0) {
      statusEl.textContent = `Parsed ${inputFiles.length} file(s), but found 0 music or podcast play records. Please include history-2021..2026.txt, observer-*.txt, or Spotify Extended Streaming History .json files.`;
      return;
    }

    statusEl.textContent = `Computing musical eras, taste galaxy, Tehran clock & unexpected connections across ${totalRecords.toLocaleString('en-US')} plays…`;
    await new Promise((r) => setTimeout(r, 20));

    const realStory = buildWrappedStory(parsed, {
      datasetMode: 'real_uploaded',
      datasetLabel: `Amir’s Personal Archive (${parsed.filesLoaded.length} files computed locally in browser)`,
    });

    renderStory(realStory);
    statusEl.textContent = `Loaded ${parsed.music.length.toLocaleString('en-US')} music plays and ${parsed.podcast.length.toLocaleString('en-US')} podcast plays.`;
    closeLoaderModal();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    statusEl.textContent = `Failed to parse local files: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function wireLoaderModal(): void {
  const openBtn = document.getElementById('open-loader-btn');
  const closeBtn = document.getElementById('close-loader-btn');
  const modal = document.getElementById('loader-modal');
  const dropzone = document.getElementById('file-dropzone');
  const multiInput = document.getElementById('file-input-multi') as HTMLInputElement | null;
  const folderInput = document.getElementById('file-input-folder') as HTMLInputElement | null;
  const restoreBtn = document.getElementById('restore-sample-btn');

  openBtn?.addEventListener('click', openLoaderModal);
  closeBtn?.addEventListener('click', closeLoaderModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeLoaderModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLoaderModal();
  });

  multiInput?.addEventListener('change', () => {
    if (multiInput.files && multiInput.files.length > 0) {
      void processLocalFiles(multiInput.files);
    }
  });
  folderInput?.addEventListener('change', () => {
    if (folderInput.files && folderInput.files.length > 0) {
      void processLocalFiles(folderInput.files);
    }
  });

  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void processLocalFiles(e.dataTransfer.files);
      }
    });
  }

  restoreBtn?.addEventListener('click', () => {
    if (state.serverStory) {
      renderStory(state.serverStory);
      closeLoaderModal();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });
}

// ============================================================================
// SCROLL PROGRESS & NAV SPY
// ============================================================================

function updateScrollProgress(): void {
  const fill = document.getElementById('reading-progress-fill');
  if (fill) {
    const maxScroll = Math.max(
      1,
      document.documentElement.scrollHeight - window.innerHeight,
    );
    const pct = Math.min(100, Math.max(0, (window.scrollY / maxScroll) * 100));
    fill.style.width = `${pct.toFixed(1)}%`;
  }

  const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-nav]'));
  let activeId = '';
  const offset = 130;
  for (const link of navLinks) {
    const id = link.dataset.nav!;
    const sec = document.getElementById(id);
    if (sec && sec.getBoundingClientRect().top <= offset) {
      activeId = id;
    }
  }
  for (const link of navLinks) {
    link.classList.toggle('is-active', link.dataset.nav === activeId);
  }
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

async function boot(): Promise<void> {
  const embedded = new URLSearchParams(location.search).get("observer") === "1";
  document.body.classList.toggle("observer-embedded", embedded);
  if (!embedded) wireLoaderModal();
  window.addEventListener('scroll', updateScrollProgress, { passive: true });

  try {
    const res = await fetch('/api/wrapped/story');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = (await res.json()) as IWrappedStoryPayload;
    state.serverStory = payload;
    renderStory(payload);
  } catch (err) {
    const root = document.getElementById('app-root')!;
    root.innerHTML = `
      <section class="chapter chapter-cover">
        <div class="chapter-inner">
          <p class="kicker">STARTUP ERROR</p>
          <h1 class="display-lg">Unable to load listening story</h1>
          <p class="lead">${esc(err instanceof Error ? err.message : String(err))}</p>
          <div class="cover-cta-row">
            <button type="button" class="btn-solid" id="retry-loader-btn">Load Local Files Instead</button>
          </div>
        </div>
      </section>
    `;
    document.getElementById('retry-loader-btn')?.addEventListener('click', openLoaderModal);
  }
}

void boot();
