import { describe, expect, it } from 'vitest';
import { isModelDirManaged, loadConfig, locateBinary } from '../src/config.js';
import { MODEL_REVISION } from '../src/modelManifest.js';

const HOME = '/Users/tester';
const none = () => false;

describe('loadConfig', () => {
  it('takes allowed folders from the arguments, as the .mcpb manifest passes them', () => {
    const c = loadConfig(['/a/b', '/c'], {}, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/a/b', '/c']);
  });

  it('adds folders from COHERE_SRT_ALLOWED_DIRS and drops duplicates and blanks', () => {
    const c = loadConfig(['/a'], { COHERE_SRT_ALLOWED_DIRS: '/b::/a' }, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/a', '/b']);
  });

  it('expands a leading ~ and drops trailing slashes', () => {
    const c = loadConfig(['~/Movies/', '/x/y/'], {}, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual([`${HOME}/Movies`, '/x/y']);
  });

  it('keeps the root folder /, which allows a file anywhere', () => {
    const c = loadConfig(['/'], {}, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/']);
  });

  it('adds the root folder / when COHERE_SRT_ALLOW_ALL is true (the extension\'s "anywhere" switch)', () => {
    const c = loadConfig(['/a'], { COHERE_SRT_ALLOW_ALL: 'true' }, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/a', '/']);
  });

  it('does not add / when COHERE_SRT_ALLOW_ALL is false or anything else', () => {
    for (const value of ['false', '', '1', 'yes', '${user_config.allow_all}']) {
      const c = loadConfig(['/a'], { COHERE_SRT_ALLOW_ALL: value }, { homedir: HOME, exists: none });
      expect(c.allowedDirs).toEqual(['/a']);
    }
  });

  it('drops an empty argument, as the extension passes one when no folder is chosen', () => {
    const c = loadConfig(['', '/a'], {}, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/a']);
  });

  it('ignores relative folders, which cannot be checked safely', () => {
    const c = loadConfig(['relative/dir', '/ok'], {}, { homedir: HOME, exists: none });
    expect(c.allowedDirs).toEqual(['/ok']);
  });

  it('uses defaults under the home folder', () => {
    const c = loadConfig([], {}, { homedir: HOME, exists: none });
    expect(c.homeDir).toBe(`${HOME}/Library/Application Support/cohere-srt`);
    expect(c.cliPath).toBe(`${HOME}/asr-bench/FluidAudio/.build/release/fluidaudiocli`);
    expect(c.modelDir).toBe(`${HOME}/Library/Application Support/cohere-srt/models/cohere-transcribe-2.0-coreml/${MODEL_REVISION}/f16`);
  });

  it('keeps the downloaded model under COHERE_SRT_HOME, in a folder per revision', () => {
    const c = loadConfig([], { COHERE_SRT_HOME: '/h' }, { homedir: HOME, exists: none });
    expect(c.modelDir).toBe(`/h/models/cohere-transcribe-2.0-coreml/${MODEL_REVISION}/f16`);
    expect(isModelDirManaged({ COHERE_SRT_HOME: '/h' })).toBe(true);
  });

  it('treats a blank or unfilled COHERE_SRT_MODEL_DIR (an empty extension setting) as not set', () => {
    for (const value of ['', '  ', '${user_config.model_dir}']) {
      const env = { COHERE_SRT_MODEL_DIR: value };
      expect(loadConfig([], env, { homedir: HOME, exists: none }).modelDir).toContain(`/${MODEL_REVISION}/f16`);
      expect(isModelDirManaged(env)).toBe(true);
    }
  });

  it('uses a model folder the user chose and does not manage it', () => {
    const env = { COHERE_SRT_MODEL_DIR: '/m' };
    expect(loadConfig([], env, { homedir: HOME, exists: none }).modelDir).toBe('/m');
    expect(isModelDirManaged(env)).toBe(false);
  });

  it('lets environment variables override every path', () => {
    const c = loadConfig([], {
      COHERE_SRT_HOME: '/h',
      COHERE_SRT_CLI: '/bin/cli',
      COHERE_SRT_MODEL_DIR: '/m',
      COHERE_SRT_FFMPEG: '/f/ffmpeg',
      COHERE_SRT_FFPROBE: '/f/ffprobe',
    }, { homedir: HOME, exists: none });
    expect(c).toMatchObject({
      homeDir: '/h', cliPath: '/bin/cli', modelDir: '/m', ffmpegPath: '/f/ffmpeg', ffprobePath: '/f/ffprobe',
    });
  });

  it('finds ffmpeg in Homebrew, because Claude Desktop starts with a short PATH', () => {
    const exists = (p: string) => p === '/opt/homebrew/bin/ffmpeg' || p === '/usr/local/bin/ffprobe';
    const c = loadConfig([], {}, { homedir: HOME, exists });
    expect(c.ffmpegPath).toBe('/opt/homebrew/bin/ffmpeg');
    expect(c.ffprobePath).toBe('/usr/local/bin/ffprobe');
  });

  it('also looks in the folders on PATH (MacPorts and others)', () => {
    const exists = (p: string) => p === '/opt/local/bin/ffmpeg' || p === '/opt/local/bin/ffprobe';
    const c = loadConfig([], { PATH: '/usr/bin:/opt/local/bin' }, { homedir: HOME, exists });
    expect(c.ffmpegPath).toBe('/opt/local/bin/ffmpeg');
    expect(c.ffprobePath).toBe('/opt/local/bin/ffprobe');
  });

  it('falls back to the bare command name when ffmpeg is not in a known place', () => {
    const c = loadConfig([], {}, { homedir: HOME, exists: none });
    expect(c.ffmpegPath).toBe('ffmpeg');
    expect(c.ffprobePath).toBe('ffprobe');
  });

  it('ignores an empty or unfilled ffmpeg setting and looks for ffmpeg instead', () => {
    const exists = (p: string) => p === '/opt/homebrew/bin/ffmpeg' || p === '/opt/homebrew/bin/ffprobe';
    const c = loadConfig([], { COHERE_SRT_FFMPEG: ' ', COHERE_SRT_FFPROBE: '${user_config.ffprobe}' }, { homedir: HOME, exists });
    expect(c.ffmpegPath).toBe('/opt/homebrew/bin/ffmpeg');
    expect(c.ffprobePath).toBe('/opt/homebrew/bin/ffprobe');
  });

  it('keeps the folders it searched, so ffmpeg installed later can still be found', () => {
    const c = loadConfig([], { PATH: '/opt/local/bin:relative' }, { homedir: HOME, exists: none });
    expect(c.binDirs).toEqual(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin']);
  });

  it('returns a frozen object', () => {
    const c = loadConfig(['/a'], {}, { homedir: HOME, exists: none });
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.allowedDirs)).toBe(true);
  });
});

describe('locateBinary', () => {
  it('keeps a path it was given', () => {
    expect(locateBinary('/x/ffmpeg', ['/opt/homebrew/bin'], () => true)).toBe('/x/ffmpeg');
  });

  it('looks again for a bare name, so a later brew install is picked up without a restart', () => {
    let installed = false;
    const exists = (p: string) => installed && p === '/opt/homebrew/bin/ffmpeg';
    expect(locateBinary('ffmpeg', ['/opt/homebrew/bin'], exists)).toBe('ffmpeg');
    installed = true;
    expect(locateBinary('ffmpeg', ['/opt/homebrew/bin'], exists)).toBe('/opt/homebrew/bin/ffmpeg');
  });
});
