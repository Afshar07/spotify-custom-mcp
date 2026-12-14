import { describe, expect, it } from 'vitest';
import { driveInput, initialDrive, selectDrive } from '../../src/picker/drive.js';

describe('publisher drive picks', () => {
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
    expect(get({ topic: 'absent' })?.reason).toMatch(/catalog/);
    expect(driveInput.safeParse({ feed: 'https://example.com' }).success).toBe(false);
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
