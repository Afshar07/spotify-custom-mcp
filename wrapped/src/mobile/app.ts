import type { IWrappedStoryPayload, IShuffleArtistPoint, IUnexpectedConnection } from '../types.js';
import { mountEraExplorer, mountTasteGalaxy, mountListeningClock, clockPeak } from './charts.js';
import { depart, reveal, toggleReceipt } from './motion.js';

type Capsule = {
  title: string; date: string; detail: string;
  tracks: Array<{ title: string; artist: string; plays: number; minutes: number }>;
  musicMinutes: number; podcastMinutes: number;
};
type Story = IWrappedStoryPayload & {
  timeCapsules?: Capsule[];
  personalNotes?: Array<{ title: string; text: string; evidence?: string }>;
};
type Chapter = { tag: string; title: string; theme: string; render: () => string; mount?: (element: HTMLElement) => void };
const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const n = (number: number): string => Number.isFinite(number) ? fmt.format(number) : '—';
const pct = (number: number): string => Number.isFinite(number) ? `${Math.round(number * 100)}%` : '—';
const bar = (number: number): number => Number.isFinite(number) ? Math.min(100, Math.max(0, number * 100)) : 0;
const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
const date = (value: string | null): string => {
  if (!value) return 'Unknown';
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Tehran' }).format(parsed) : esc(value);
};
const hour = (value: number | null): string => value !== null && Number.isFinite(value) ? `${String(value).padStart(2, '0')}:00` : '—';
const heading = (eyebrow: string, title: string, subtitle: string): string => `<div class="st-heading"><div class="st-kicker">${eyebrow}</div><h1>${title}</h1><p>${subtitle}</p></div>`;
const receipt = (summary: string, body: string): string => `<details class="st-receipt"><summary aria-expanded="false">${summary}<span aria-hidden="true">+</span></summary><div class="st-fold"><div class="st-receipt-body">${body}</div></div></details>`;
const row = (label: string, detail: string, value: string): string => `<div class="st-list-row"><div class="st-row-copy"><strong dir="auto">${esc(label)}</strong><span dir="auto">${esc(detail)}</span></div><b>${esc(value)}</b></div>`;
const metric = (value: string, label: string): string => `<div class="st-stat"><strong>${value}</strong><span>${label}</span></div>`;
const empty = (copy: string): string => `<div class="st-panel"><p>${copy}</p></div>`;
function chooseQuiz(story: Story): { options: IShuffleArtistPoint[]; winner: IShuffleArtistPoint } | null {
  const distinct = new Map<string, IShuffleArtistPoint>();
  for (const artist of [...story.shuffleParadox.scatterPoints, ...story.shuffleParadox.topSkipStoppers]) {
    if (artist.shuffleExposedPlays >= 20 && Number.isFinite(artist.shuffleHoldRate)) distinct.set(artist.artist, artist);
  }
  const ranked = Array.from(distinct.values()).sort((a, b) => b.shuffleHoldRate - a.shuffleHoldRate || b.shuffleExposedPlays - a.shuffleExposedPlays);
  const winner = ranked[0];
  if (!winner) return null;
  const alternatives = ranked.filter(a => Math.round(a.shuffleHoldRate * 100) < Math.round(winner.shuffleHoldRate * 100));
  if (!alternatives.length) return null;
  const middle = alternatives[Math.floor(alternatives.length / 2)]!;
  const options = [alternatives[0]!, winner, middle].filter((v, i, arr) => arr.findIndex(x => x.artist === v.artist) === i).sort((a,b)=>a.artist.localeCompare(b.artist));
  return { options, winner };
}
function surpriseCopy(card: IUnexpectedConnection): { title: string; label: string; body: string; caveat: string } {
  const a = card.evidenceRows[0] ?? [];
  switch (card.id) {
    case 'bridge_artist': return { title: 'The artist who fits in both worlds', label: 'of measured listening connections lead to other groups of artists', body: `${a[0] ?? 'This artist'} often appears alongside different groups in the same listening session. Think of the song that fits two very different playlists.`, caveat: 'A connection means artists were played in the same session. It does not tell us why you picked them.' };
    case 'circadian_inversion': return { title: 'Two sides of the day', label: 'late-night share vs daytime share', body: `${a[0] ?? 'One artist'} turns up especially often in your late-night listening. Other artists turn up more in daylight.`, caveat: 'These are recorded listening times in Tehran, not proof of your schedule or your mood.' };
    case 'shuffle_immunity': return { title: 'Hard to skip', label: 'of recorded shuffle starts became longer listens', body: `${a[0] ?? 'This artist'} stood out in your shuffle history, beyond your three most listened-to artists.`, caveat: 'Only plays with enough information to classify are counted. This is not proof of a favorite.' };
    case 'marathon_vs_cameo': return { title: 'One track turns into a whole session', label: 'average tracks played in a row by each artist', body: `${a[0] ?? 'One artist'} tends to appear in runs of several songs. Some other artists tend to get one song at a time.`, caveat: 'Consecutive plays reflect listening records. They do not necessarily mean every track was chosen on purpose.' };
    case 'longest_comeback': return { title: 'Some songs find their way back', label: 'between recorded longer listens', body: `${a[0] ?? 'A familiar song'} by ${a[1] ?? 'one of your artists'} returned after a long gap in the supplied history.`, caveat: 'A gap can include missing history or listening elsewhere. It does not prove you forgot the song.' };
    case 'podcast_crossover': return { title: 'When talk takes over', label: 'of recorded listening time at this hour went to podcasts', body: `At ${a[0] ?? 'this hour'} Tehran time, podcasts made up an especially large share of your recorded listening.`, caveat: 'This shows when you listen, not why.' };
    case 'replay_magnet': return { title: 'Wait, play that again', label: 'recorded back-button starts', body: `${a[0] ?? 'A familiar track'} by ${a[1] ?? 'one of your artists'} showed up repeatedly after a back-button action.`, caveat: 'The back button can restart a song or move backward. It does not prove a deliberate replay.' };
    default: return { title: 'Another listening pattern', label: 'recorded in your history', body: 'The listening records show another connection. Open the receipt to see the supporting numbers.', caveat: 'A pattern does not prove why it happened.' };
  }
}
function receiptTable(card: IUnexpectedConnection): string {
  const names: Record<string, string> = { 'Home Cluster': 'Artist group', 'Cross-Cluster Share': 'Connections to other groups', 'Top Co-Listened Neighbor': 'Often played alongside', 'Sustained Plays': 'Longer listens', 'Shuffle Hold Rate': 'Longer listens on shuffle', 'Intentional Plays': 'Directly started plays', 'Avg Listen (s)': 'Average listening time', 'Avg Consecutive Tracks': 'Tracks in a row', 'Session Runs': 'Runs', 'Recorded gap': 'Gap in history', 'Back-Button Restarts': 'Back-button starts', 'Restart Rate': 'Back-button share' };
  return `<div class="st-rows">${card.evidenceRows.slice(0, 5).map(values => `<div class="st-evidence-row"><strong dir="auto">${esc(values[0])}</strong>${values.slice(1).map((value, idx) => `<div><span>${esc(names[card.evidenceColumns[idx+1]!] ?? card.evidenceColumns[idx+1])}</span><b dir="auto">${esc(value)}</b></div>`).join('')}</div>`).join('')}</div>`;
}
function start(story: Story): void {
  const root = document.querySelector<HTMLElement>('#soundtrack')!;
  const i = story.integrity, p = story.podcasts, s = story.shuffleParadox;
  const totalHours = i.totalMusicHours + i.totalPodcastHours;
  const quiz = chooseQuiz(story);
  let answer: string | null = null;
  let capsuleIndex: number | null = null;
  let surpriseIndex = 0;
  let rediscoveryIndex = 0;
  let current = 0;
  const notes = Array.isArray(story.personalNotes) ? story.personalNotes.slice(0, 6) : [];
  const capsules = Array.isArray(story.timeCapsules) ? story.timeCapsules.slice(0, 4) : [];
  function quizResult(): string {
    if (!quiz || answer === null) return '';
    const correct = quiz.winner.artist === answer;
    return `<div class="st-result"><div class="st-kicker">${correct ? 'You got it.' : 'Plot twist.'}</div><h2 dir="auto">${esc(quiz.winner.artist)}</h2><div class="st-number">${pct(quiz.winner.shuffleHoldRate)}</div><p>of ${n(quiz.winner.shuffleExposedPlays)} recorded shuffle starts became longer listens.</p><div class="st-bars">${quiz.options.map(a => `<div><span dir="auto">${esc(a.artist)} <b>${pct(a.shuffleHoldRate)}</b></span><div class="st-meter"><i style="width:${bar(a.shuffleHoldRate)}%"></i></div></div>`).join('')}</div></div>`;
  }
  function capsuleResult(): string {
    if (capsuleIndex === null) return '<p class="st-hint">Tap a sealed date. No peeking.</p>';
    const c = capsules[capsuleIndex];
    if (!c) return '';
    return `<div class="st-result"><div class="st-kicker">FROM THE ARCHIVE · ${date(c.date)}</div><h2 dir="auto">${esc(c.title)}</h2><p dir="auto">${esc(c.detail)}</p><div class="st-grid-two">${metric(n(c.musicMinutes), 'minutes of music')}${metric(n(c.podcastMinutes), 'minutes of podcasts')}</div><div class="st-list">${c.tracks.map((t, idx) => row(t.title, `${t.artist} · ${n(t.plays)} ${t.plays === 1 ? 'play' : 'plays'}`, `${n(t.minutes)}m`)).join('')}</div>${receipt('Show me why', '<p>These tracks and listening minutes come from recorded plays on this date. They are a memory of what was logged, not a complete account of your day.</p>')}</div>`;
  }
  function comebackResult(): string {
    const r = story.forgotten.rediscoveries[rediscoveryIndex];
    if (!r) return '';
    const max = Math.max(1, ...r.sparkline);
    return `<div class="st-result"><div class="st-kicker">THE COMEBACK</div><h2 dir="auto">${esc(r.title)}</h2><p dir="auto">${esc(r.artist)}</p><div class="st-number">${n(r.gapDays)}<small> days</small></div><div class="st-spark" aria-label="Recorded longer listens in chronological periods">${r.sparkline.map(v => `<i style="height:${v > 0 ? Math.max(5, bar(v/max)) : 2}%"></i>`).join('')}</div><div class="st-grid-two">${metric(n(r.beforePlays), 'longer listens before')}${metric(n(r.afterPlays), 'longer listens after')}</div>${receipt('Show me why', `<p>Last recorded longer listen before the gap: ${date(r.dormantFromIso)}. Recorded return: ${date(r.returnedIso)}.</p><p>${r.overlapsCoverageGap ? 'This gap includes missing history, so it may look longer than it really was.' : 'The records show a gap between longer listens. It does not prove the song disappeared from your life.'}</p>`)}</div>`;
  }
  function surpriseResult(): string {
    const card = story.unexpectedConnections[surpriseIndex];
    if (!card) return '';
    const copy = surpriseCopy(card);
    return `<div class="st-result st-surprise"><div class="st-kicker">RECEIPT ${String(surpriseIndex + 1).padStart(2,'0')} / ${String(story.unexpectedConnections.length).padStart(2,'0')}</div><h2>${esc(copy.title)}</h2><div class="st-number">${esc(card.heroMetric)}</div><p>${esc(copy.label)}</p><p>${esc(copy.body)}</p>${receipt('Show me why', `<p>${esc(copy.caveat)}</p>${receiptTable(card)}`)}</div>`;
  }
  const chapters: Chapter[] = [
    { tag: 'Opening', title: 'Your Soundtrack', theme: 'ember', render: () => `<div class="st-hero-art" aria-hidden="true"><div class="st-disc"><i></i><i></i><i></i><i></i><i></i><div class="st-disc-label">SIDE<br>A<span>∞</span></div></div><span class="st-orbit st-orbit-one"></span><span class="st-orbit st-orbit-two"></span></div><div class="st-cover-copy"><div class="st-kicker">A LISTENING STORY · ${esc(i.dateMinIso?.slice(0,4) ?? '—')}–${esc(i.dateMaxIso?.slice(0,4) ?? '—')}</div><h1>Your<br/><em>Soundtrack.</em></h1><p>Every replay, every detour, every song that made you stay. Let's take a trip through the records.</p><div class="st-hero-count">${n(totalHours)} <small>hours of audio on record · about ${n(Math.round(totalHours/24))} days non-stop</small></div></div><div class="st-grid-two">${metric(n(i.uniqueArtists), 'artists in your history')}${metric(n(i.activeDays), 'days with recorded listening')}</div>${receipt('About this story', `<p>History from ${date(i.dateMinIso)} to ${date(i.dateMaxIso)}. Only the available records are included. Listening days and audio hours are separate measures; rewinds and replays count as time listened.</p>${i.coverageGaps.length ? `<p>${i.coverageGaps.length === 1 ? '1 gap in coverage is' : n(i.coverageGaps.length) + ' gaps in coverage are'} marked throughout the story.</p>` : ''}`)}` },
    { tag: 'Eras', title: 'The eras of you', theme: 'peach', render: () => `${heading('SEASON 01 · THE TIMELINE', 'You didn’t have<br/>just one era.', 'Different artists took the lead as your listening changed. Pick a period and see what was on repeat.')}<div id="chapter-chart"></div>${receipt('How the eras were found', '<p>Nearby months with similar artists are grouped. Imagine looking through old playlists and seeing when the names at the top changed. These are listening eras, not claims about your life events.</p>')}`, mount: (el: HTMLElement) => mountEraExplorer(el, story) },
    { tag: 'Galaxy', title: 'Your taste galaxy', theme: 'violet', render: () => `${heading('SEASON 02 · THE CONNECTIONS', 'Your music has<br/>its own universe.', 'Some artists show up together, others live in different corners of your library. Tap a point to see who travels with whom.')}<div id="chapter-chart"></div>${receipt('What connects two artists?', '<p>The lines are based on artists appearing within the same listening sessions. Just like the songs you play together in the car, they can form recognizable groups without sharing an official genre.</p>')}`, mount: (el: HTMLElement) => mountTasteGalaxy(el, story) },
    { tag: 'Clock', title: 'A day in headphones', theme: 'aqua', render: () => `${heading('SEASON 03 · YOUR LISTENING CLOCK', 'What time<br/>sounds like you?', 'Spin through the hours by tapping the dial. Notice when music makes way for conversation.')}<div class="st-grid-two">${metric(hour(clockPeak(story,'music')), 'busiest music hour')}${metric(hour(clockPeak(story,'podcast')), 'busiest podcast hour')}</div><div id="chapter-chart"></div>${receipt('Show me why', '<p>All clock times use Tehran local time. These hours combine the available records across years, so the clock is a pattern, not a single typical day.</p>')}`, mount: (el: HTMLElement) => mountListeningClock(el, story) },
    { tag: 'Quiz', title: 'Beat the shuffle', theme: 'acid', render: () => `${heading('SEASON 04 · A LITTLE GAME', 'Guess who<br/>stops the skip.', 'When you shuffle, some tracks stick around longer than others. Among these artists, who held your attention most often?')}${quiz ? `<div class="st-options" aria-label="Choose an answer">${quiz.options.map((a, index) => `<button type="button" class="st-option${answer === a.artist ? ' st-picked' : ''}" data-answer="${index}" aria-pressed="${answer === a.artist}" aria-disabled="${answer !== null}"><span>${String(index+1).padStart(2,'0')}</span><strong dir="auto">${esc(a.artist)}</strong><b aria-hidden="true">↗</b></button>`).join('')}</div><div id="quiz-result" aria-live="polite">${quizResult()}</div>` : empty('There are not enough distinct artists with recorded shuffle plays to make a fair quiz.')}<div class="st-grid-two">${metric(pct(s.shuffleHoldRate), 'longer listens on shuffle')}${metric(n(s.longestSkipStreak), 'longest recorded run of early skips')}</div>${receipt('Show me why', '<p>A longer listen means a track finished, ran for at least 45 seconds, or reached a substantial part of a known track length. We compare artists with enough classified shuffle plays to distinguish their rates. Uncertain plays are not treated as deliberate skips.</p>')}` },
    { tag: 'Time machine', title: 'Open a time capsule', theme: 'gold', render: () => `${heading('SEASON 05 · FROM THE ARCHIVE', 'A little time<br/>travel.', 'Pick a date and see what was actually playing in that moment.')}<div class="st-capsule-grid">${capsules.map((c, idx) => `<button type="button" class="st-capsule" data-capsule="${idx}" aria-pressed="${capsuleIndex === idx}"><span class="st-capsule-icon" aria-hidden="true">✳</span><b>${date(c.date)}</b><span>OPEN CAPSULE ↗</span></button>`).join('')}</div><div id="capsule-result" aria-live="polite">${capsuleResult()}</div>` },
    { tag: 'Comebacks', title: 'The songs that came back', theme: 'rose', render: () => `${heading('SEASON 06 · SECOND CHANCES', 'Hello again,<br/>old friend.', 'Some songs reappear long after their last recorded listen. The first note can feel familiar, even years later. Explore the gaps in your own history.')}<div class="st-chips" aria-label="Choose a returning song">${story.forgotten.rediscoveries.slice(0, 4).map((r, idx) => `<button type="button" data-comeback="${idx}" aria-pressed="${rediscoveryIndex===idx}" dir="auto">${esc(r.title)}</button>`).join('')}</div><div id="comeback-result" aria-live="polite">${comebackResult() || empty('No returning tracks were identified in the supplied history.')}</div>${story.forgotten.forgottenTracks.length ? `<div class="st-list"><h3>Still waiting for a comeback</h3>${story.forgotten.forgottenTracks.slice(0,3).map(r => row(r.title,r.artist,`${n(r.daysDormant)}d gap`)).join('')}</div>` : ''}` },
    { tag: 'Podcasts', title: 'The other soundtrack', theme: 'blue', render: () => `${heading('SEASON 07 · THE SPOKEN WORD', 'Sometimes a story<br/>beats a song.', 'From a quick conversation to a long episode spread over several days, here is the spoken side of your listening.')}<div class="st-number">${n(p.totalHours)}<small> hours of podcasts</small></div><div class="st-language"><div class="st-language-ring" style="--st-persian:${bar(p.languageSplit.persianHours / Math.max(0.001,p.totalHours))}%;--st-english:${bar((p.languageSplit.persianHours + p.languageSplit.englishHours) / Math.max(0.001,p.totalHours))}%"><span>${n(p.uniqueShows)}<small>shows</small></span></div><div class="st-language-key"><div><i></i>Persian <b>${n(p.languageSplit.persianHours)}h</b></div><div><i></i>English <b>${n(p.languageSplit.englishHours)}h</b></div><div><i></i>Mixed/unknown <b>${n(p.languageSplit.mixedHours)}h</b></div></div></div><div class="st-list"><h3>Shows you spent the most time with</h3>${p.topShows.slice(0,5).map(t => row(t.showName,`${n(t.uniqueEpisodes)} ${t.uniqueEpisodes === 1 ? 'episode' : 'episodes'}`,`${n(t.hours)}h`)).join('')}</div><div class="st-panel"><div class="st-kicker">AN EPISODE ISN'T ALWAYS ONE SITTING</div><div class="st-number">${pct(p.multiSessionRateOverall)}</div><p>of episodes appear in multiple listening sessions.</p>${p.longestMultiSessionEpisode ? `<p>One that kept coming back: <strong dir="auto">${esc(p.longestMultiSessionEpisode.episodeTitle)}</strong> across ${n(p.longestMultiSessionEpisode.sessionCount)} recorded sessions.</p>` : ''}</div>${receipt('Show me why', '<p>Language is estimated for shows where it is not known. Mixed or unknown time is kept separate. Multiple sessions are groups of recorded plays of the same episode separated by more than 45 minutes; this does not prove you finished it.</p>')}` },
    { tag: 'Receipts', title: 'The unexpected', theme: 'violet', render: () => `${heading('SEASON 08 · THE RECEIPTS', 'Wait. Really?', 'Hidden patterns in the records. One small surprise at a time.')}<div id="surprise-result" aria-live="polite">${surpriseResult() || empty('No unexpected connections met the evidence requirements.')}</div>${story.unexpectedConnections.length > 1 ? `<div class="st-inline-nav"><button type="button" data-surprise="prev" aria-disabled="${surpriseIndex === 0}">← Previous</button><span id="surprise-counter">${surpriseIndex+1} / ${story.unexpectedConnections.length}</span><button type="button" data-surprise="next" aria-disabled="${surpriseIndex === story.unexpectedConnections.length-1}">Next receipt →</button></div>` : ''}` },
    { tag: 'A personal note', title: 'A little closer', theme: 'peach', render: () => `${heading('SEASON 09 · OUTSIDE THE NUMBERS', 'A little more<br/>than a playlist.', 'The records are one part of the story. Here are a few connections worth thinking about.')}<div class="st-notes">${notes.map((note, idx) => `<article class="st-note"><div class="st-kicker">NOTE ${String(idx+1).padStart(2,'0')}</div><h2 dir="auto">${esc(note.title)}</h2><p dir="auto">${esc(note.text)}</p>${note.evidence ? receipt('What this is based on', `<p dir="auto">${esc(note.evidence)}</p>`) : ''}</article>`).join('')}</div><p class="st-hint">These are observations or interpretations, not psychological measurements.</p>` },
    { tag: 'Replay', title: 'The final track', theme: 'ember', render: () => `${heading('THE FINAL TRACK · FOR NOW', 'Look how much<br/>you’ve heard.', 'Your taste has shifted, branched out, and circled back. Every recorded play is a tiny piece of that story.')}<div class="st-recap"><div class="st-kicker">YOUR SOUNDTRACK // RECAP</div><div class="st-number">${n(totalHours)}<small> hours</small></div><div class="st-grid-two">${metric(n(i.uniqueArtists), 'artists')}${metric(n(i.uniqueTracks), 'tracks')}${metric(n(i.uniqueShows), 'podcast shows')}${metric(n(i.activeDays), 'listening days')}</div><div class="st-list">${story.eras.topRiverArtists.slice(0,3).map((name,idx) => row(name, 'Top music artist by recorded hours', `0${idx+1}`)).join('')}</div><div class="st-kicker">${date(i.dateMinIso)} — ${date(i.dateMaxIso)}</div></div>${receipt('Check the listening records', `<p>${n(i.totalMusicPlays)} music records and ${n(i.totalPodcastPlays)} podcast records. ${n(i.overlapDeduplicatedCount)} overlapping records removed; ${n(i.skippedMalformedRows)} unreadable rows skipped.</p><p>Missing time is not silence. Playback data can include repeats, rewinds, and short starts.</p>${i.coverageGaps.length ? `<p>Notable missing periods:</p><ul>${i.coverageGaps.slice(0,8).map(g => `<li>${date(g.startIso)}–${date(g.endIso)} (${n(g.days)} days)</li>`).join('')}</ul>` : ''}`)}<button type="button" class="st-restart" data-go="0">Play the story again ↺</button>` }
  ].filter(ch => (ch.tag !== 'Time machine' || capsules.length > 0) && (ch.tag !== 'A personal note' || notes.length > 0));
  root.className = 'st-shell';
  root.removeAttribute('aria-live');
  const container = document.createElement('div');
  container.className = 'st-layout';
  container.innerHTML = `<header class="st-header"><div class="st-brand">YOUR SOUNDTRACK<span> / </span><small id="chapter-position"></small></div><button type="button" class="st-index-toggle" aria-controls="chapter-index" aria-expanded="false" aria-label="Show chapter list"><span aria-hidden="true"></span></button><nav class="st-progress" id="chapter-progress" aria-label="Story progress"></nav></header><div class="st-shade" aria-hidden="true"></div><nav id="chapter-index" class="st-index" aria-hidden="true" inert aria-label="Chapters"></nav><main class="st-main" id="chapter" tabindex="-1"></main><footer class="st-nav"><button type="button" class="st-previous" id="st-prev" aria-label="Previous chapter">←</button><button type="button" class="st-next" id="st-next">Next chapter <span aria-hidden="true">→</span></button></footer>`;
  root.replaceChildren(container);
  const main = root.querySelector<HTMLElement>('#chapter')!;
  const progress = root.querySelector<HTMLElement>('#chapter-progress')!;
  const index = root.querySelector<HTMLElement>('#chapter-index')!;
  const indexToggle = root.querySelector<HTMLButtonElement>('.st-index-toggle')!;
  const previous = root.querySelector<HTMLButtonElement>('#st-prev')!;
  const next = root.querySelector<HTMLButtonElement>('#st-next')!;
  const shade = root.querySelector<HTMLElement>('.st-shade')!;
  const background = [progress, main, previous.parentElement!];
  progress.innerHTML = chapters.map((chapter, idx) => `<button type="button" data-go="${idx}" aria-label="${esc(chapter.title)}"></button>`).join('');
  index.innerHTML = chapters.map((chapter, idx) => `<button type="button" data-go="${idx}"><span>${String(idx+1).padStart(2,'0')}</span>${esc(chapter.title)}</button>`).join('');
  let menuOpen = false;
  function menu(open: boolean): void {
    if (open === menuOpen) return;
    menuOpen = open;
    container.classList.toggle('st-menu-open', open);
    indexToggle.setAttribute('aria-expanded', String(open));
    indexToggle.setAttribute('aria-label', open ? 'Close chapter list' : 'Show chapter list');
    if (!open) indexToggle.focus({ preventScroll: true });
    index.toggleAttribute('inert', !open);
    index.setAttribute('aria-hidden', String(!open));
    if (open) {
      const selected = index.querySelector<HTMLButtonElement>('[aria-current]')!;
      index.scrollTop = selected.offsetTop - (index.clientHeight - selected.offsetHeight) / 2;
      selected.focus({ preventScroll: true });
    }
    for (const node of background) {
      node.toggleAttribute('inert', open);
      if (open) node.setAttribute('aria-hidden', 'true');
      else node.removeAttribute('aria-hidden');
    }
  }
  function restart(): void {
    answer = null;
    capsuleIndex = null;
    rediscoveryIndex = surpriseIndex = 0;
    show(0);
  }
  function show(idx: number, focus = true): void {
    menu(false);
    if (idx < 0 || idx >= chapters.length || (focus && idx === current)) return;
    const direction = Math.sign(idx - current);
    depart(container, main, direction);
    current = idx;
    const chapter = chapters[current]!;
    container.dataset.theme = chapter.theme;
    container.style.setProperty('--st-travel', `${direction * 10}vw`);
    root.querySelector<HTMLElement>('#chapter-position')!.textContent = `${String(current+1).padStart(2,'0')} / ${String(chapters.length).padStart(2,'0')}`;
    main.innerHTML = `<section class="st-chapter" aria-label="${esc(chapter.title)}">${i.datasetMode === 'sample_preview' ? '<div class="st-preview">Sample preview · not your actual listening history</div>' : ''}${chapter.render()}</section>`;
    const chart = main.querySelector<HTMLElement>('#chapter-chart');
    if (chart) chapter.mount?.(chart);
    for (const nav of [progress, index]) {
      nav.querySelectorAll('button').forEach((button, pos) => {
        button.classList.toggle('past', pos < current);
        button.classList.toggle('active', pos === current);
        if (pos === current) button.setAttribute('aria-current', 'step');
        else button.removeAttribute('aria-current');
      });
    }
    previous.disabled = current === 0;
    next.innerHTML = current === chapters.length-1 ? 'Start again <span aria-hidden="true">↺</span>' : current === 0 ? 'Start your story <span aria-hidden="true">→</span>' : 'Next chapter <span aria-hidden="true">→</span>';
    main.scrollTop = 0;
    if (focus) main.focus({preventScroll:true});
  }
  function showResult(selector: string, html: string): void {
    reveal(main, main.querySelector<HTMLElement>(selector)!, html);
  }
  function changeSurprise(delta: number): void {
    surpriseIndex = Math.min(story.unexpectedConnections.length-1, Math.max(0,surpriseIndex+delta));
    showResult('#surprise-result', surpriseResult());
    main.querySelector<HTMLElement>('#surprise-counter')!.textContent = `${surpriseIndex+1} / ${story.unexpectedConnections.length}`;
    main.querySelector<HTMLButtonElement>('[data-surprise="prev"]')!.setAttribute('aria-disabled', String(surpriseIndex === 0));
    main.querySelector<HTMLButtonElement>('[data-surprise="next"]')!.setAttribute('aria-disabled', String(surpriseIndex === story.unexpectedConnections.length-1));
  }
  root.addEventListener('click', e => {
    const source = e.target as Element;
    if (source === shade) return menu(false);
    if (source.closest('.st-departure')) return;
    const summary = source.closest<HTMLElement>('summary');
    if (summary) {
      e.preventDefault();
      return toggleReceipt(main, summary);
    }
    const target = source.closest<HTMLButtonElement>('button');
    if (!target || target.getAttribute('aria-disabled') === 'true') return;
    if (target === indexToggle) menu(!menuOpen);
    else if (target.matches('.st-restart') || (target === next && current === chapters.length-1)) restart();
    else if (target.dataset.go !== undefined) show(Number(target.dataset.go));
    else if (target === previous) show(current-1);
    else if (target === next) show(current+1);
    else if (target.dataset.answer !== undefined && quiz && answer===null) {
      const selection = quiz.options[Number(target.dataset.answer)];
      if (!selection) return;
      answer = selection.artist;
      main.querySelectorAll<HTMLButtonElement>('[data-answer]').forEach(button => {
        button.setAttribute('aria-disabled', 'true');
        button.setAttribute('aria-pressed', String(button === target));
        button.classList.toggle('st-picked', button === target);
      });
      showResult('#quiz-result', quizResult());
    } else if (target.dataset.capsule !== undefined) {
      capsuleIndex = Number(target.dataset.capsule);
      main.querySelectorAll<HTMLButtonElement>('[data-capsule]').forEach(b => b.setAttribute('aria-pressed',String(b===target)));
      showResult('#capsule-result', capsuleResult());
    } else if (target.dataset.comeback !== undefined) {
      rediscoveryIndex = Number(target.dataset.comeback);
      main.querySelectorAll<HTMLButtonElement>('[data-comeback]').forEach(b => b.setAttribute('aria-pressed',String(b===target)));
      showResult('#comeback-result', comebackResult());
    } else if (target.dataset.surprise) changeSurprise(target.dataset.surprise === 'next' ? 1 : -1);
  });
  root.addEventListener('keydown', e => {
    if (menuOpen) {
      if (e.key === 'Escape') { e.preventDefault(); menu(false); }
      if (e.key === 'Tab') {
        const buttons = [indexToggle, ...index.querySelectorAll('button')];
        const pos = buttons.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        buttons[(pos + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]!.focus();
      }
      return;
    }
    const target = e.target as Element;
    if (target.closest('button, input, select, textarea, details, .st-chart, #chapter-chart')) return;
    if (e.key === 'ArrowRight' && current < chapters.length-1) { e.preventDefault(); show(current+1); }
    if (e.key === 'ArrowLeft' && current > 0) { e.preventDefault(); show(current-1); }
  });
  // A horizontal fling can consume the next synthetic click, even after
  // WebView delivers a clean touchstart/end. Handle the release directly on
  // navigation and timeline controls. Leave vertical scroll and drags alone.
  let press: Touch | undefined;
  root.addEventListener('touchstart', e => {
    const target = (e.target as Element).closest('button');
    press = e.touches.length === 1 && target?.closest('.st-nav, .st-chart--era') ? e.touches[0] : undefined;
  }, { passive: true });
  root.addEventListener('touchmove', e => {
    const point = e.touches[0];
    if (press && point && Math.hypot(press.clientX-point.clientX, press.clientY-point.clientY) > 12) press = undefined;
  }, { passive: true });
  root.addEventListener('touchcancel', () => { press = undefined; }, { passive: true });
  root.addEventListener('touchend', e => {
    const start = press, end = e.changedTouches[0];
    press = undefined;
    if (!start || !end || !e.cancelable || Math.hypot(start.clientX-end.clientX, start.clientY-end.clientY) > 12) return;
    const button = (e.target as Element).closest('button');
    if (!button || !button.contains(document.elementFromPoint(end.clientX, end.clientY))) return;
    e.preventDefault();
    button.focus({ preventScroll: true });
    button.click();
  }, { passive: false });

  let startTouch: { x: number; y: number } | null = null;
  main.addEventListener('touchstart', e => {
    const target = e.target as Element;
    if (menuOpen || e.touches.length !== 1 || target.closest('button, input, details, .st-chart, #chapter-chart, .st-chips, [role="slider"]')) { startTouch=null; return; }
    startTouch={x:e.touches[0]!.clientX,y:e.touches[0]!.clientY};
  },{passive:true});
  main.addEventListener('touchcancel', () => {startTouch=null;}, {passive:true});
  main.addEventListener('touchend', e => {
    if (menuOpen || !startTouch || e.changedTouches.length!==1) return;
    const t=e.changedTouches[0]!, dx=t.clientX-startTouch.x, dy=t.clientY-startTouch.y;
    startTouch=null;
    if (Math.abs(dx)<75 || Math.abs(dx)<Math.abs(dy)*1.8) return;
    if (dx<0 && current<chapters.length-1) show(current+1);
    if (dx>0 && current>0) show(current-1);
  },{passive:true});
  show(0,false);
}
async function loadStory(): Promise<void> {
  const root = document.querySelector<HTMLElement>('#soundtrack')!;
  try {
    const response=await fetch('/api/wrapped/story', { cache: 'no-store', credentials:'same-origin' });
    if (!response.ok) throw new Error('Story unavailable');
    const story=await response.json() as Story;
    if (!story.integrity || !story.eras || !story.galaxy || !story.clock || !story.podcasts || !story.forgotten || !story.shuffleParadox || !Array.isArray(story.unexpectedConnections)) throw new Error('Story unavailable');
    start(story);
  } catch {
    root.className='st-loading';
    root.replaceChildren();
    const title=document.createElement('h1'); title.textContent='Couldn’t open your soundtrack.';
    const msg=document.createElement('p'); msg.textContent='Your listening history is not available right now. No changes were made.';
    const retry=document.createElement('button'); retry.className='st-next'; retry.textContent='Try again'; retry.onclick=() => void loadStory();
    root.append(title,msg,retry);
  }
}
void loadStory();
