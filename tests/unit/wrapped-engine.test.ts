import { describe, expect, it } from 'vitest';
import {
  buildWrappedStory,
  getTehranDayKey,
  getTehranParts,
  parseTimestampMs,
  parseUploadedListeningFiles,
} from '../../wrapped/src/wrapped-engine.js';
import { buildSamplePreviewStory } from '../../wrapped/src/sample-preview.js';

describe('Amir Wrapped deterministic parser and story engine', () => {
  it('normalizes PostgreSQL +00 offsets and ISO timestamps cleanly', () => {
    const pgMs = parseTimestampMs('2026-12-01 16:03:51.226+00');
    const isoMs = parseTimestampMs('2026-12-01T16:03:51.226Z');
    expect(pgMs).not.toBeNull();
    expect(pgMs).toBe(isoMs);
    expect(parseTimestampMs('invalid-ts')).toBeNull();
  });

  it('parses quoted TSV snapshot exports, joins catalog metadata, and deduplicates Archive/Observer overlap', () => {
    const catalogFile = {
      name: 'historical-item-catalog.txt',
      content: [
        'item_id\tmaster_metadata_track_name\tmaster_metadata_album_artist_name\tmaster_metadata_album_album_name\tspotify_track_uri\tepisode_name\tepisode_show_name\tspotify_episode_uri',
        '101\t"Toranj (Live)"\tMohsen Namjoo\tToranj\tspotify:track:t1\t\\N\t\\N\t\\N',
        '102\tReckoner\tRadiohead\tIn Rainbows\tspotify:track:t2\t\\N\t\\N\t\\N',
        '201\t\\N\t\\N\t\\N\t\\N\t"خلاصه کتاب تفکر سریع و کند"\t"پادکست بی‌پلاس"\tspotify:episode:e1',
      ].join('\n'),
    };

    const historyFile = {
      name: 'history-2026.txt',
      content: [
        'item_id\tts\tms_played\tplatform\tconn_country\treason_start\treason_end\tshuffle\tskipped',
        '101\t2026-12-01 18:30:00+00\t270000\tios\tIR\tclickrow\ttrackdone\tfalse\tfalse',
        '102\t2026-12-01 18:36:00+00\t12000\tios\tIR\tfwdbtn\tfwdbtn\ttrue\ttrue',
        '102\t2026-12-01 18:37:00+00\t18000\tios\tIR\ttrackdone\tlogout\tfalse\tfalse',
        '201\t2026-12-01 05:30:00+00\t2400000\tios\tIR\tclickrow\ttrackdone\tfalse\tfalse',
      ].join('\n'),
    };

    const observerFile = {
      name: 'observer-reconstructed-plays.txt',
      content: [
        '### latest-reconstructed-plays',
        'play_id\tstarted_at\tended_at\tlistened_ms\tcontent_type\tspotify_uri\titem_name\tcreator_name\tcollection_name\titem_duration_ms\tplay_outcome\treason_start\treason_end\tshuffle\tskipped\tlistening_session_id',
        // Overlaps Archive play within +-120s on spotify:track:t1 -> must be deduplicated!
        'p-1\t2026-12-01 18:30:10.000+00\t2026-12-01 18:30:40.000+00\t270000\tmusic\tspotify:track:t1\tToranj (Live)\tMohsen Namjoo\tToranj\t274000\tcompleted\tclickrow\ttrackdone\tfalse\tfalse\tsess-1',
        // Distinct Observer play -> must be kept!
        'p-2\t2026-12-26 18:55:00.000+00\t2026-12-26 19:00:00.120+00\t288000\tmusic\tspotify:track:t2\tReckoner\tRadiohead\tIn Rainbows\t290000\tcompleted\tfwdbtn\ttrackdone\ttrue\tfalse\tsess-2',
      ].join('\n'),
    };

    const parsed = parseUploadedListeningFiles([catalogFile, historyFile, observerFile]);

    expect(parsed.archiveMusicPlays).toBe(3);
    expect(parsed.observerMusicPlays).toBe(1);
    expect(parsed.overlapDeduplicatedCount).toBe(1);
    expect(parsed.music.length).toBe(4);
    expect(parsed.podcast.length).toBe(1);

    const story = buildWrappedStory(parsed, {
      datasetMode: 'real_uploaded',
      datasetLabel: 'Unit test dataset',
    });

    // Coverage gap between Dec 1 and Dec 26 (25 days >= 21 days) must be flagged!
    expect(story.integrity.coverageGaps.length).toBe(1);
    expect(story.integrity.coverageGaps[0]!.days).toBeGreaterThanOrEqual(24);

    // Interruption (logout at 18s) must be separated and NOT counted as negative skip
    expect(story.shuffleParadox.interruptedOrUncertainCount).toBe(1);
    expect(story.shuffleParadox.shuffleSkipCount).toBe(1);
    expect(story.shuffleParadox.sustainedCount).toBe(2);

    // Persian script podcast detection & Asia/Tehran conversion (05:30 UTC = 09:00 Tehran)
    expect(story.podcasts.languageSplit.persianPlays).toBe(1);
    expect(story.podcasts.languageSplit.persianShare).toBe(1);
    expect(story.clock.hourlyBins[9]!.podcastPlays).toBe(1);
  });

  it('parses standard Spotify Extended Streaming History JSON exports', () => {
    const jsonFile = {
      name: 'Streaming_History_Audio_2025.json',
      content: JSON.stringify([
        {
          ts: '2025-05-10T20:00:00Z',
          ms_played: 245000,
          master_metadata_track_name: 'Says',
          master_metadata_album_artist_name: 'Nils Frahm',
          master_metadata_album_album_name: 'Spaces',
          spotify_track_uri: 'spotify:track:nils1',
          reason_start: 'clickrow',
          reason_end: 'trackdone',
          shuffle: false,
          skipped: false,
        },
        {
          ts: '2025-05-11T05:00:00Z',
          ms_played: 1800000,
          episode_name: 'TSMC Deep Dive',
          episode_show_name: 'Acquired',
          spotify_episode_uri: 'spotify:episode:acq1',
          reason_start: 'clickrow',
          reason_end: 'trackdone',
        },
      ]),
    };

    const parsed = parseUploadedListeningFiles([jsonFile]);
    expect(parsed.music.length).toBe(1);
    expect(parsed.podcast.length).toBe(1);
    expect(parsed.music[0]!.artist).toBe('Nils Frahm');
    expect(parsed.podcast[0]!.showName).toBe('Acquired');
  });

  it('keeps known Persian shows and unknown mixed script separate in both totals and years', () => {
    const plays = [
      { ts: '2026-12-01T01:00:00Z', ms_played: 3600000, episode_name: 'Episode 1', episode_show_name: 'Tabaghe 16 طبقه', spotify_episode_uri: 'spotify:episode:one' },
      { ts: '2026-12-01T02:00:00Z', ms_played: 3600000, episode_name: 'aب', episode_show_name: 'xی', spotify_episode_uri: 'spotify:episode:two' },
      { ts: '2026-12-01T03:00:00Z', ms_played: 3600000, episode_name: 'JS', episode_show_name: 'Syntax - Tasty Web Development Treats', spotify_episode_uri: 'spotify:episode:three' },
    ];
    const parsed = parseUploadedListeningFiles([{ name: 'Streaming_History_Audio_2026.json', content: JSON.stringify(plays) }]);
    const story = buildWrappedStory(parsed, { datasetMode: 'real_uploaded', datasetLabel: 'fixture' });
    expect(story.podcasts.languageSplit.persianHours).toBe(1);
    expect(story.podcasts.languageSplit.englishHours).toBe(1);
    expect(story.podcasts.languageSplit.mixedHours).toBe(1);
    expect(story.podcasts.yearlyLanguageEvolution[0]).toMatchObject({ persianHours: 1, englishHours: 1, mixedHours: 1 });
    expect(story.podcasts.topShows.find(s => s.showName.includes('Tabaghe'))?.language).toBe('persian');
  });

  it('produces a complete, rich Sample Preview story across all 7 chapters and 5+ unexpected connections', () => {
    const story = buildSamplePreviewStory();

    expect(story.integrity.datasetMode).toBe('sample_preview');
    expect(story.integrity.totalMusicPlays).toBeGreaterThan(2000);
    expect(story.integrity.totalPodcastPlays).toBeGreaterThan(100);
    expect(story.integrity.coverageGaps.length).toBeGreaterThanOrEqual(1);

    // Chapter 1: Eras
    expect(story.eras.detectedEras.length).toBeGreaterThanOrEqual(2);
    expect(story.eras.monthlyTimeline.some((m) => m.isCoverageGap)).toBe(true);

    // Chapter 2: Taste Galaxy
    expect(story.galaxy.nodes.length).toBeGreaterThanOrEqual(10);
    expect(story.galaxy.edges.length).toBeGreaterThanOrEqual(10);
    expect(story.galaxy.clusters.length).toBeGreaterThanOrEqual(2);

    // Chapter 3: 24h Tehran Clock
    expect(story.clock.hourlyBins).toHaveLength(24);
    expect(story.timeZone).toBe('Asia/Tehran');

    // Chapter 4: Shuffle Paradox
    expect(story.shuffleParadox.topSkipStoppers.length).toBeGreaterThanOrEqual(3);
    expect(story.shuffleParadox.rapidSwitchStreaks).toBeGreaterThanOrEqual(1);
    expect(story.shuffleParadox.interruptedOrUncertainCount).toBeGreaterThan(0);

    // Chapter 5: Forgotten Favorites & Rediscoveries
    expect(story.forgotten.forgottenTracks.length).toBeGreaterThanOrEqual(1);
    expect(story.forgotten.rediscoveries.length).toBeGreaterThanOrEqual(1);

    // Chapter 6: Bilingual Podcasts
    expect(story.podcasts.languageSplit.persianHours).toBeGreaterThan(0);
    expect(story.podcasts.languageSplit.englishHours).toBeGreaterThan(0);
    expect(story.podcasts.topShows.length).toBeGreaterThanOrEqual(4);

    // Chapter 7: At least 5 genuinely surprising programmatically discovered connections
    expect(story.unexpectedConnections.length).toBeGreaterThanOrEqual(5);
    for (const finding of story.unexpectedConnections) {
      expect(finding.observation.length).toBeGreaterThan(10);
      expect(finding.interpretation.length).toBeGreaterThan(10);
      expect(finding.evidenceRows.length).toBeGreaterThan(0);
    }
  });

  it('matches Intl.DateTimeFormat(Asia/Tehran) across pre-2022 DST boundaries, post-2022 dates, midnight rollovers, and Iranian weekends', () => {
    const referenceFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      weekday: 'short',
      hour12: false,
    });

    const referenceParts = (ms: number) => {
      const parts = referenceFormatter.formatToParts(new Date(ms));
      let year = 0;
      let month = 0;
      let day = 0;
      let hour = 0;
      let weekday = '';
      for (const p of parts) {
        if (p.type === 'year') year = Number(p.value);
        else if (p.type === 'month') month = Number(p.value);
        else if (p.type === 'day') day = Number(p.value);
        else if (p.type === 'hour') hour = Number(p.value) % 24;
        else if (p.type === 'weekday') weekday = p.value;
      }
      const mm = String(month).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      return {
        year,
        month,
        monthKey: `${year}-${mm}`,
        dayKey: `${year}-${mm}-${dd}`,
        hour,
        isWeekend: weekday === 'Thu' || weekday === 'Fri',
      };
    };

    const samples = [
      // Pre-2022 winter (UTC+3:30) and spring DST transition (2021-03-21 20:30Z -> +4:30)
      '2021-01-01T20:29:59Z',
      '2021-01-01T20:30:00Z',
      '2021-03-21T20:29:59Z',
      '2021-03-21T20:30:00Z',
      '2021-07-15T19:29:59Z', // 23:59:59 IRDT (+4:30)
      '2021-07-15T19:30:00Z', // 00:00:00 next day IRDT (+4:30)
      '2021-09-21T19:29:59Z', // just before fall-back
      '2021-09-21T19:30:00Z', // fall-back to +3:30
      // Final Iran DST cycle in 2022 & exact cutoff boundary (2022-09-22T00:00:00Z)
      '2022-03-21T20:29:59Z',
      '2022-03-21T20:30:00Z',
      '2022-06-15T19:30:00Z',
      '2022-09-21T19:29:59Z',
      '2022-09-21T19:30:00Z',
      '2022-09-21T23:59:59Z',
      '2022-09-22T00:00:00Z',
      // Post-2022 permanent UTC+3:30 (both summer & winter, plus leap year 2024)
      '2023-03-22T20:30:00Z',
      '2023-07-15T20:29:59Z',
      '2023-07-15T20:30:00Z',
      '2024-02-28T20:30:00Z', // rolls into 2024-02-29 (leap day, Thu -> weekend)
      '2024-02-29T20:30:00Z', // rolls into 2024-03-01 (Fri -> weekend)
      '2024-03-01T20:30:00Z', // rolls into 2024-03-02 (Sat -> not Iran weekend)
      // Midnight & year rollover (2025-12-31 20:30Z -> 2026-01-01 00:00 Tehran, Thu -> weekend)
      '2025-12-31T20:29:59Z',
      '2025-12-31T20:30:00Z',
      // Explicit Wed -> Thu -> Fri -> Sat weekend boundary checks
      '2026-12-02T20:29:59Z', // Wed 23:59:59 Tehran (not weekend)
      '2026-12-02T20:30:00Z', // Thu 00:00:00 Tehran (weekend)
      '2026-12-03T20:30:00Z', // Fri 00:00:00 Tehran (weekend)
      '2026-12-04T20:29:59Z', // Fri 23:59:59 Tehran (weekend)
      '2026-12-04T20:30:00Z', // Sat 00:00:00 Tehran (not weekend)
      '2026-12-27T23:59:59Z',
    ];

    for (const iso of samples) {
      const ms = Date.parse(iso);
      const expected = referenceParts(ms);
      expect(getTehranParts(ms), iso).toEqual(expected);
      expect(getTehranDayKey(ms), iso).toBe(expected.dayKey);
    }

    // Verify specific expected rollover & weekend values directly
    expect(getTehranParts(Date.parse('2026-12-02T20:29:59Z'))).toEqual({
      year: 2026,
      month: 12,
      monthKey: '2026-12',
      dayKey: '2026-12-02',
      hour: 23,
      isWeekend: false,
    });
    expect(getTehranParts(Date.parse('2026-12-02T20:30:00Z'))).toEqual({
      year: 2026,
      month: 12,
      monthKey: '2026-12',
      dayKey: '2026-12-03',
      hour: 0,
      isWeekend: true,
    });
    expect(getTehranParts(Date.parse('2026-12-04T20:30:00Z'))).toEqual({
      year: 2026,
      month: 12,
      monthKey: '2026-12',
      dayKey: '2026-12-05',
      hour: 0,
      isWeekend: false,
    });
  });
});
