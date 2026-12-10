import { RollingIncrease } from '../rolling-increase';

const WINDOW = 1000;

describe('RollingIncrease', () => {
  it('counts nothing for the first reading', () => {
    expect(new RollingIncrease(WINDOW).record('a', 500, 0)).toBe(0);
  });

  it('counts what was added within the window and lets it age out', () => {
    const increase = new RollingIncrease(WINDOW);
    increase.record('a', 10, 0);

    expect(increase.record('a', 15, 100)).toBe(5);
    expect(increase.record('a', 22, 600)).toBe(12);
    expect(increase.record('a', 22, 1099)).toBe(12);
    expect(increase.record('a', 22, 1100)).toBe(7);
    expect(increase.record('a', 22, 1600)).toBe(0);
  });

  it('measures a change after a long quiet spell from the quiet total', () => {
    const increase = new RollingIncrease(WINDOW);
    increase.record('a', 10, 0);

    expect(increase.record('a', 13, 60_000)).toBe(3);
  });

  it('starts over when the counter goes down', () => {
    const increase = new RollingIncrease(WINDOW);
    increase.record('a', 100, 0);
    increase.record('a', 150, 10);

    expect(increase.record('a', 4, 20)).toBe(0);
    expect(increase.record('a', 9, 30)).toBe(5);
  });

  it('keeps keys apart and forgets one', () => {
    const increase = new RollingIncrease(WINDOW);
    increase.record('a', 1, 0);
    increase.record('b', 1, 0);

    expect(increase.record('a', 4, 10)).toBe(3);
    expect(increase.record('b', 2, 10)).toBe(1);

    increase.forget('a');
    expect(increase.record('a', 9, 20)).toBe(0);
    expect(increase.record('b', 2, 20)).toBe(1);
  });

  it('holds a bounded history however often it is read', () => {
    const increase = new RollingIncrease(5 * 60_000);
    // A counter that moves every 30 s, read every 5 s for a day.
    for (let now = 0; now <= 24 * 60 * 60_000; now += 5000) {
      increase.record('a', Math.floor(now / 30_000), now);
    }

    expect((increase as any).readings.get('a').length).toBeLessThanOrEqual(11);
  });
});
