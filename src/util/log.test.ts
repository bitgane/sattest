import { channelSink, log, setLogSink, type LogSink } from './log.js';

function recorder() {
  const lines: { level: string; message: string; args: unknown[] }[] = [];
  const at =
    (level: string) =>
    (message: string, ...args: unknown[]) =>
      lines.push({ level, message, args });
  const sink: LogSink = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  return { sink, lines };
}

describe('log', () => {
  afterEach(() => setLogSink(undefined));

  it('writes to the console until a sink is set', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    log.warn('[x] hello', 1);
    expect(warn).toHaveBeenCalledWith('[x] hello', 1);
    warn.mockRestore();
  });

  it('writes to the sink it is given, and back to the console when cleared', () => {
    const { sink, lines } = recorder();
    setLogSink(sink);
    log.error('[x] failed', 'detail');
    expect(lines).toEqual([{ level: 'error', message: '[x] failed', args: ['detail'] }]);

    setLogSink(undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    log.error('[x] again');
    expect(error).toHaveBeenCalledWith('[x] again');
    expect(lines).toHaveLength(1);
    error.mockRestore();
  });

  it('hands a channel errors as text, so they are not logged as {}', () => {
    const { sink, lines } = recorder();
    setLogSink(channelSink(sink));
    const err = new Error('relay unreachable');
    log.warn('[x] skipped:', err, { n: 1 });
    expect(lines[0].args[0]).toEqual(expect.stringContaining('Error: relay unreachable'));
    expect(lines[0].args[1]).toEqual({ n: 1 });
  });
});
