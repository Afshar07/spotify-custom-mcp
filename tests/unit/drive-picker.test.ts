import { describe, expect, it } from 'vitest';
import { driveInput, driveSpotifyUri, initialDrive, publisherContext, selectDrive } from '../../src/picker/drive.js';

describe('publisher drive picks', () => {
  it('uses an honest fallback when a replacement publisher summary is missing or marked up', () => {
    for (const summary of [undefined, '  ', '<script>bad</script>', '&lt;b&gt;', '&#60;b&#62;']) {
      expect(publisherContext(summary)).toBe('Publisher summary unavailable.');
    }
    expect(publisherContext(' A & B  meet. ')).toBe('A & B meet.');
    expect(publisherContext('a'.repeat(400))).toHaveLength(320);
  });
  it('keeps a stable normalized intent and labels duration independently of relevance', () => {
    const state = initialDrive();
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args));
    const pick = get({ topic: '  ENGINEERING ', budgetMinutes: 30 })!;
    expect(pick.minutes).toBe(79);
    expect(pick.durationLabel).toMatch(/several drives/);
    expect(pick.description).toMatch(/Richard Hipp/);
    expect(pick.description).not.toMatch(/[<>]/);
    expect(get({ topic: 'engineering', budgetMinutes: 90 })).toMatchObject({ pickId: pick.pickId, durationLabel: 'Fits this drive' });
    expect(get({ topic: 'Persian business' })?.show).toBe('طبقه ۱۶');
    expect(get({ topic: 'testing', budgetMinutes: 30 })).toMatchObject({ minutes: 11, durationLabel: 'Fits this drive' });
    expect(get({ topic: 'absent' })?.reason).toMatch(/catalog/);
    expect(driveInput.safeParse({ feed: 'https://example.com' }).success).toBe(false);
  });
  it('maps only the current catalog revision to an exact Spotify episode', () => {
    const state = initialDrive();
    const first = selectDrive(state, driveInput.parse({}))!;
    expect(driveSpotifyUri(state, first.pickId)).toBe('spotify:episode:0UZ6mJUgl2qZkKWvfpatdY');
    const next = selectDrive(state, driveInput.parse({ action: 'another', requestId: 'another', expectedPick: first.pickId }))!;
    expect(driveSpotifyUri(state, first.pickId)).toBeUndefined();
    expect(driveSpotifyUri(state, next.pickId)).toBe('spotify:episode:' + next.spotifyEpisodeId);
  });
  it('rotates independently of explicit feedback and only resumes confirmed progress', () => {
    const state = initialDrive();
    const get = (args: unknown) => selectDrive(state, driveInput.parse(args));
    expect(get({ action: 'continue' })).toBeNull();
    const first = get({})!;
    const advance = { action: 'different', expectedPick: first.pickId, requestId: 'rotate' };
    const second = get(advance)!;
    expect(get(advance)).toEqual(second);
    expect(state.excluded).toEqual([]);
    expect(() => get({ ...advance, requestId: 'new' })).toThrow(/changed/);
    expect(second.startSeconds).toBe(0);
    const started = get({ action: 'progress', requestId: 'start', expectedPick: second.pickId })!;
    expect(get({ action: 'continue' })?.startSeconds).toBeNull();
    get({ action: 'progress', requestId: 'confirm', expectedPick: started.pickId, positionSeconds: 45 });
    expect(get({})?.startSeconds).toBe(45);
    const rotated = get({ action: 'another', expectedPick: get({})!.pickId, requestId: 'next' })!;
    expect(rotated.startSeconds).toBe(0);
    get({ action: 'dislike', expectedPick: rotated.pickId, requestId: 'dislike' });
    expect(state.excluded).toHaveLength(1);
  });
});
