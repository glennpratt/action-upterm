import {when} from 'jest-when';
import path from 'path';
import {DEFAULT_UPTERM_SERVER} from './knownHosts';

jest.mock('@actions/core');
jest.mock('@actions/tool-cache', () => ({
  downloadTool: jest.fn(),
  extractTar: jest.fn()
}));

jest.mock('fs', () => ({
  mkdirSync: jest.fn(() => true),
  existsSync: jest.fn(() => true),
  statSync: jest.fn(),
  appendFileSync: jest.fn(() => true),
  writeFileSync: jest.fn(() => true),
  readFileSync: jest.fn(() => '{}'),
  rmSync: jest.fn(() => undefined),
  mkdtempSync: jest.fn((prefix: string) => `${prefix}abc123`),
  chmodSync: jest.fn(),
  promises: {
    access: jest.fn()
  }
}));

// Mock os.tmpdir() to return a consistent path for testing
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  tmpdir: jest.fn(() => '/mock-tmp'),
  homedir: jest.fn(() => '/mock-home')
}));

// Partial mock: shellEscape is a pure string function that the assertions
// below depend on producing real output. Automocking it would make every
// command string contain "undefined".
jest.mock('./helpers', () => ({
  ...jest.requireActual('./helpers'),
  execShellCommand: jest.fn(),
  sleep: jest.fn()
}));

// Kept for fs.PathLike type annotations below; the runtime handle is mockFs.
import fs from 'fs';

const DOWNLOAD_PATH = '/tmp/upterm.tar.gz';
const EXTRACT_DIR = '/tmp/upterm-unique-a1b2c3d4';

const RUNNER_TEMP = '/runner/_temp';

// Helper to get expected paths. Both dirs come from the mocked mkdtempSync,
// which appends 'abc123' to whatever prefix path.join() gave it. Built with
// path.join() rather than a hardcoded forward-slash literal: Node's path
// module uses the REAL host's separators regardless of any mocked
// process.platform, so on an actual Windows runner path.join() yields
// backslashes here too - matching the raw value production derives the same
// way (RUNNER_TEMP has no drive letter, so this is the ONLY shape difference
// to worry about for these two).
const UPTERM_DATA_DIR = path.join(RUNNER_TEMP, 'upterm-action-') + 'abc123';
const UPTERM_RUNTIME_DIR = path.join(RUNNER_TEMP, 'upterm-rt-') + 'abc123';

process.env.RUNNER_TEMP = RUNNER_TEMP;

const READY_SESSION = {name: 'gha-3f9a1c05', status: 'ready', sessionId: 's1', sshCommand: 'ssh user@session123.upterm.dev', guestCount: 0};

function readySession(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({...READY_SESSION, ...overrides});
}

// What upterm v0.38.0+ publishes beside sshCommand for READY_SESSION's relay.
const JOIN_COMMAND = 'upterm join ssh://user@session123.upterm.dev';

// "ready" straight from upterm's record: the admin query failed, so there is no
// sshCommand and nothing to connect to yet.
const noDetail = JSON.stringify({name: 'gha-3f9a1c05', status: 'ready', sessionId: 's1'});
const endedResponse = JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'session_ended'});

function sessionInfoCalls(): number {
  return mockedExecShellCommand.mock.calls.filter(c => c[0].includes('session info')).length;
}

/** The job summary as the action built it: every builder call, in order, as [method, ...args]. */
function summaryCalls(): unknown[][] {
  const builder = core.summary as unknown as Record<string, jest.Mock>;
  return ['addHeading', 'addRaw', 'addCodeBlock']
    .flatMap(method => builder[method].mock.calls.map((args, i) => ({order: builder[method].mock.invocationCallOrder[i], call: [method, ...args]})))
    .sort((a, b) => a.order - b.order)
    .map(({call}) => call);
}

// Everything the action imports is re-acquired here. resetModules() hands the
// re-required action new mock instances; any handle captured at module scope
// would point at the old ones and see zero calls.
let core: jest.Mocked<typeof import('@actions/core')>;
let mockFs: jest.Mocked<typeof import('fs')>;
let mockedToolCache: jest.Mocked<typeof import('@actions/tool-cache')>;
let mockedExecShellCommand: jest.MockedFunction<typeof import('./helpers').execShellCommand>;
let mockedSleep: jest.MockedFunction<typeof import('./helpers').sleep>;
let ShellCommandError: typeof import('./helpers').ShellCommandError;
let run: typeof import('.').run;
let getUptermArchitecture: typeof import('.').getUptermArchitecture;
let getUptermDownloadUrl: typeof import('.').getUptermDownloadUrl;

function loadAction(): void {
  jest.resetModules();

  core = require('@actions/core');
  mockFs = require('fs');
  mockedToolCache = require('@actions/tool-cache');

  const helpers = require('./helpers');
  mockedExecShellCommand = helpers.execShellCommand;
  mockedSleep = helpers.sleep;
  ShellCommandError = helpers.ShellCommandError;

  ({run, getUptermArchitecture, getUptermDownloadUrl} = require('.'));
}

function baselineInputs(): void {
  when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');
  when(core.getInput).calledWith('known-hosts').mockReturnValue('@cert-authority myserver ssh-ed25519 AAAATEST');
  when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
  when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
  when(core.getInput).calledWith('authorized-keys').mockReturnValue('');
  when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
  when(core.getInput).calledWith('upterm-version').mockReturnValue('');
  when(core.getInput).calledWith('detached').mockReturnValue('false');
  when(core.getInput).calledWith('inherit-path').mockReturnValue('false');
  when(core.getInput).calledWith('default-shell').mockReturnValue('');
  when(core.getInput).calledWith('github-token').mockReturnValue('');
  when(core.getInput).calledWith('wait-for-session').mockReturnValue('');
  when(core.getInput).calledWith('upterm-repository').mockReturnValue('');
  when(core.getInput).calledWith('allow-exec').mockReturnValue('');
  when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('0');
  when(core.getInput).calledWith('end-by').mockReturnValue('');
  when(core.getInput).calledWith('ssh-command-status').mockReturnValue('');
  when(core.getInput).calledWith('ssh-command-status-context').mockReturnValue('');
}

/**
 * Default shell responses. `upterm version` must satisfy the gate, and both
 * `upterm host` (the launch itself) and `session info` must return JSON - a
 * bare 'foobar' would make parseSessionInfo() throw rather than exercise the
 * path under test.
 *
 * Responses are consumed one per lookup, first by the launch and then by each
 * monitoring poll; the last one repeats forever, so a sequence ending in a
 * terminal status keeps waitForSession() bounded.
 */
function baselineShell(...sessionResponses: string[]): void {
  const queue = sessionResponses.length ? [...sessionResponses] : [readySession()];
  mockedExecShellCommand.mockImplementation(async (cmd: string) => {
    if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
    // No upterm on PATH: the action downloads one.
    if (cmd === 'command -v upterm') throw new ShellCommandError('Command failed with exit code 1: command -v upterm', 1);
    if (cmd.includes('upterm host') || cmd.includes('session info')) return queue.length > 1 ? (queue.shift() as string) : queue[0];
    return 'foobar';
  });
}

/**
 * Filesystem baseline for LIFECYCLE tests.
 *
 * The default existsSync returns true for everything, which makes
 * continueFileExists() true on the first poll - so a lifecycle test would exit
 * with "'/continue' file was created" before ever consuming its session
 * response. Any test asserting on ready/ended/disconnected must use this.
 */
// Opt-in, not part of the shared beforeEach: every test that relies on the
// default '/continue' file to end the monitoring loop would break.
function fsWithoutExitFiles(): void {
  mockFs.existsSync.mockImplementation((filePath: fs.PathLike) => {
    const p = filePath.toString();
    // CONTINUE_FILE_PATHS: '/continue' (unix), 'C:/msys64/continue' (win32),
    // plus $GITHUB_WORKSPACE/continue.
    if (p.endsWith('continue')) return false;
    return true;
  });
}

/**
 * State the POST action needs to see itself as the post half of a run main
 * already started. Shared by the POST action tests and the join timeout
 * (upterm owns the deadline) tests, both of which exercise runPost().
 */
function postState(overrides: Record<string, string> = {}): void {
  when(core.getState).calledWith('isPost').mockReturnValue('true');
  when(core.getState).calledWith('message').mockReturnValue('SSH: ssh user@session.upterm.dev');
  when(core.getState).calledWith('sessionName').mockReturnValue('gha-3f9a1c05');
  when(core.getState).calledWith('uptermBaseDir').mockReturnValue('/runner/_temp/upterm-action-abc');
  when(core.getState).calledWith('uptermRuntimeDir').mockReturnValue('/runner/_temp/upterm-rt-abc');
  when(core.getState).calledWith('sessionStarted').mockReturnValue('true');
  for (const [k, v] of Object.entries(overrides)) when(core.getState).calledWith(k).mockReturnValue(v);
}

/**
 * A statSync mock from a path's mtime. undefined means the path does not
 * exist, which throws ENOENT unless throwIfNoEntry is false - as fs does.
 */
function statSyncFrom(mtimeOf: (p: string) => number | undefined): typeof fs.statSync {
  return ((p: fs.PathLike, options?: fs.StatSyncOptions) => {
    const mtimeMs = mtimeOf(p.toString());
    if (mtimeMs !== undefined) return {mtimeMs} as fs.Stats;
    if (options?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), {code: 'ENOENT'});
  }) as unknown as typeof fs.statSync;
}

/**
 * Continue files by path, with their mtimes (or a function giving the mtime at
 * each look); a path not listed does not exist.
 */
function continueFiles(mtimes: Record<string, number | (() => number)>): void {
  mockFs.statSync.mockImplementation(
    statSyncFrom(p => {
      const mtime = mtimes[p];
      return typeof mtime === 'function' ? mtime() : mtime;
    })
  );
}

describe('upterm GitHub integration', () => {
  const originalPlatform = process.platform;
  const originalArch = process.arch;

  beforeEach(() => {
    loadAction();

    Object.defineProperty(process, 'platform', {
      value: originalPlatform
    });
    Object.defineProperty(process, 'arch', {
      value: originalArch
    });

    mockedSleep.mockResolvedValue(undefined);
    mockedToolCache.downloadTool.mockResolvedValue(DOWNLOAD_PATH);
    mockedToolCache.extractTar.mockResolvedValue(EXTRACT_DIR);
    // Reset fs mocks - everything exists by default (directories, the /continue file, etc.)
    mockFs.existsSync.mockImplementation(() => true);
    // The action stats the continue files at launch and on every poll, and
    // counts one whose mtime changed. Route that through existsSync, which is
    // how these tests control the files, and give a file that exists a new
    // mtime at every look, so it always reads as just touched and counts.
    // continueFiles() sets real mtimes for the tests that care.
    let mtime = 0;
    mockFs.statSync.mockImplementation(statSyncFrom(p => (mockFs.existsSync(p) ? ++mtime : undefined)));

    baselineInputs();
    baselineShell();

    // exportXdgEnvironment() writes to the real process.env; these survive
    // between tests and would mask a missing assignment.
    delete process.env.XDG_RUNTIME_DIR;
    delete process.env.XDG_STATE_HOME;
    delete process.env.XDG_CONFIG_HOME;
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform
    });
    Object.defineProperty(process, 'arch', {
      value: originalArch
    });
  });

  describe('upterm helpers', () => {
    it('maps supported architectures correctly', () => {
      expect(getUptermArchitecture('x64')).toBe('amd64');
      expect(getUptermArchitecture('arm64')).toBe('arm64');
      expect(getUptermArchitecture('ppc64le')).toBeNull();
    });

    it('builds download url for latest release when version unset', () => {
      when(core.getInput).calledWith('upterm-version').mockReturnValue('');
      expect(getUptermDownloadUrl('linux', 'x64')).toBe('https://github.com/owenthereal/upterm/releases/latest/download/upterm_linux_amd64.tar.gz');
      expect(getUptermDownloadUrl('darwin', 'arm64')).toBe('https://github.com/owenthereal/upterm/releases/latest/download/upterm_darwin_arm64.tar.gz');
      expect(getUptermDownloadUrl('win32', 'x64')).toBe('https://github.com/owenthereal/upterm/releases/latest/download/upterm_windows_amd64.tar.gz');
    });

    it('builds download url for specific release when version provided', () => {
      when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.30.0');
      expect(getUptermDownloadUrl('linux', 'x64')).toBe('https://github.com/owenthereal/upterm/releases/download/v0.30.0/upterm_linux_amd64.tar.gz');
      expect(getUptermDownloadUrl('win32', 'arm64')).toBe('https://github.com/owenthereal/upterm/releases/download/v0.30.0/upterm_windows_arm64.tar.gz');
    });

    it("builds download url from upterm-repository's releases, for a fork's build", () => {
      when(core.getInput).calledWith('upterm-repository').mockReturnValue(' glennpratt/upterm ');
      when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.40.1-exec.1');
      expect(getUptermDownloadUrl('linux', 'x64')).toBe('https://github.com/glennpratt/upterm/releases/download/v0.40.1-exec.1/upterm_linux_amd64.tar.gz');
    });
  });

  describe('ssh-command-status', () => {
    const env = {GITHUB_RUN_ID: '777', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'build', GITHUB_SERVER_URL: 'https://github.com'};
    const saved: Record<string, string | undefined> = {};
    let createCommitStatus: jest.Mock;
    let gh: {context: Record<string, unknown>; getOctokit: jest.Mock};

    const statuses = () => createCommitStatus.mock.calls.map(c => c[0]);

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      fsWithoutExitFiles();
      baselineShell(readySession(), endedResponse);
      for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
      when(core.getInput).calledWith('github-token').mockReturnValue('ghs_token');
      gh = require('@actions/github');
      gh.context.sha = 'mergesha';
      gh.context.payload = {};
      createCommitStatus = jest.fn().mockResolvedValue({});
      gh.getOctokit.mockReturnValue({rest: {repos: {createCommitStatus}}});
    });

    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('posts nothing unless opted in', async () => {
      await run();
      expect(createCommitStatus).not.toHaveBeenCalled();
    });

    it('posts pending before the launch, then the ssh command once the session is ready', async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(gh.getOctokit).toHaveBeenCalledWith('ghs_token');
      const common = {
        owner: 'test-owner',
        repo: 'test-repo',
        sha: 'mergesha',
        context: 'upterm / build',
        target_url: 'https://github.com/test-owner/test-repo/actions/runs/777/attempts/2'
      };
      expect(statuses()).toEqual([
        {...common, state: 'pending', description: 'Starting an upterm session'},
        {...common, state: 'pending', description: 'ssh user@session123.upterm.dev'}
      ]);
      // The first status goes out before upterm is downloaded.
      expect(createCommitStatus.mock.invocationCallOrder[0]).toBeLessThan(mockedToolCache.downloadTool.mock.invocationCallOrder[0]);
      expect(core.saveState).toHaveBeenCalledWith('sshCommandStatus', JSON.stringify(common).replace('"target_url"', '"targetUrl"'));
    });

    it("posts on a pull request's head commit, which is what the pull request shows", async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      gh.context.payload = {pull_request: {head: {sha: 'headsha'}}};
      await run();
      expect(statuses().map(st => st.sha)).toEqual(['headsha', 'headsha']);
    });

    it('takes its context from ssh-command-status-context, for matrix jobs that share an id', async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      when(core.getInput).calledWith('ssh-command-status-context').mockReturnValue('upterm / linux');
      await run();
      expect(statuses().map(st => st.context)).toEqual(['upterm / linux', 'upterm / linux']);
    });

    it('fails before downloading anything when the token may not post statuses, and says which permission', async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      createCommitStatus.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), {status: 403}));
      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('ssh-command-status could not post a commit status on mergesha'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('`permissions: statuses: write`'));
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(mockedExecShellCommand.mock.calls.map(c => c[0])).not.toContainEqual(expect.stringContaining('upterm host'));
    });

    it('only warns when a later update fails: the session carries on', async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      createCommitStatus.mockResolvedValueOnce({}).mockRejectedValue(new Error('Bad Gateway'));
      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not update commit status "upterm / build"'));
    });

    it('marks the status as an error when the launch fails after the first one', async () => {
      when(core.getInput).calledWith('ssh-command-status').mockReturnValue('true');
      baselineShell(noDetail);
      await run();

      expect(core.setFailed).toHaveBeenCalled();
      expect(statuses().map(st => [st.state, st.description])).toEqual([
        ['pending', 'Starting an upterm session'],
        ['error', 'The upterm session could not start']
      ]);
      expect(core.saveState).not.toHaveBeenCalledWith('sshCommandStatus', expect.anything());
    });

    it('marks it ended in the post step, once the session is stopped', async () => {
      const target = {owner: 'o', repo: 'r', sha: 's', context: 'upterm / build', targetUrl: 'u'};
      postState({sshCommandStatus: JSON.stringify(target)});
      baselineShell(endedResponse);
      await run();

      expect(statuses()).toEqual([{owner: 'o', repo: 'r', sha: 's', context: 'upterm / build', target_url: 'u', state: 'success', description: 'The upterm session has ended'}]);
      const stop = mockedExecShellCommand.mock.calls.findIndex(c => c[0].includes('session stop'));
      expect(stop).toBeGreaterThanOrEqual(0);
      expect(createCommitStatus.mock.invocationCallOrder[0]).toBeGreaterThan(mockedExecShellCommand.mock.invocationCallOrder[stop]);
    });

    it('posts nothing in the post step when main published no status', async () => {
      postState();
      baselineShell(endedResponse);
      await run();
      expect(createCommitStatus).not.toHaveBeenCalled();
    });
  });

  describe('session limits: idle-timeout-minutes and end-by', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host --detach'));
    const helpCalls = () => mockedExecShellCommand.mock.calls.filter(c => c[0].includes('upterm host --help')).length;
    const infoLines = () => core.info.mock.calls.map(c => String(c[0]));
    const BOTH_FLAGS = '      --end-at string         End the session at this time\n      --idle-timeout duration   Once a guest has joined\n';

    /** A shell whose upterm answers `host --help` with helpText, launches, and answers info with ended. */
    function uptermWithHelp(helpText: string, ended = endedResponse): void {
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.40.1-exec.2\n';
        if (cmd.includes('upterm host --help')) return helpText;
        if (cmd.includes('upterm host')) return readySession();
        if (cmd.includes('session info')) return ended;
        return '';
      });
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      fsWithoutExitFiles();
    });

    it('passes the default 15-minute idle timeout, and says how to keep the session, when upterm has --idle-timeout', async () => {
      when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('');
      uptermWithHelp(BOTH_FLAGS);
      await run();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(launchCall()).toContain(' --idle-timeout 15m');
      expect(launchCall()).not.toContain('--end-at');
      expect(infoLines()).toContainEqual(expect.stringContaining('the session ends after 15 minute(s) with nobody connected'));
      expect(infoLines()).toContainEqual(expect.stringMatching(/upterm session set gha-[0-9a-f]{8} --idle-timeout 0 -- ending it is then your job: upterm session stop gha-[0-9a-f]{8}$/));
    });

    it('drops the default idle timeout with a note, and still launches, against an upterm without --idle-timeout', async () => {
      when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('15');
      uptermWithHelp('      --read-only   Let guests only watch\n');
      await run();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(launchCall()).not.toContain('--idle-timeout');
      expect(infoLines()).toContainEqual(expect.stringContaining('No idle timeout: the one installed from owenthereal/upterm (upterm-version: latest) has no --idle-timeout'));
      expect(infoLines()).not.toContainEqual(expect.stringContaining('Idle timeout:'));
    });

    it('fails before the launch when an idle timeout other than the default was asked for and upterm has no --idle-timeout', async () => {
      when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('5');
      uptermWithHelp('');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('idle-timeout-minutes needs an upterm with --idle-timeout'));
      expect(launchCall()).toBeUndefined();
    });

    it('passes no idle timeout, and does not ask upterm about it, for 0', async () => {
      uptermWithHelp(BOTH_FLAGS);
      await run();
      expect(launchCall()).not.toContain('--idle-timeout');
      expect(helpCalls()).toBe(0);
    });

    it('passes end-by to upterm as UTC', async () => {
      when(core.getInput).calledWith('end-by').mockReturnValue('2099-01-02T08:30:00-05:00');
      uptermWithHelp(BOTH_FLAGS);
      await run();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(launchCall()).toContain(" --end-at '2099-01-02T13:30:00Z'");
      expect(infoLines()).toContain('End time: the session ends at 2099-01-02T13:30:00Z, whoever is connected.');
    });

    it('fails before the launch when end-by is set and upterm has no --end-at', async () => {
      when(core.getInput).calledWith('end-by').mockReturnValue('2099-01-02T13:30:00Z');
      uptermWithHelp('      --idle-timeout duration\n');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('end-by needs an upterm with --end-at'));
      expect(launchCall()).toBeUndefined();
    });

    it.each([
      ['in 30m', 'end-by must be an RFC 3339 time such as 2026-12-04T18:30:00Z, got "in 30m"'],
      ['2099-01-02', 'end-by must be an RFC 3339 time such as 2026-12-04T18:30:00Z, got "2099-01-02"'],
      ['2099-01-02T13:30:00', 'end-by must be an RFC 3339 time such as 2026-12-04T18:30:00Z, got "2099-01-02T13:30:00"'],
      ['2000-01-02T13:30:00Z', 'end-by 2000-01-02T13:30:00Z has already passed: no session started']
    ])('refuses end-by %p before downloading anything', async (value, message) => {
      when(core.getInput).calledWith('end-by').mockReturnValue(value);
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(message);
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
    });

    it.each(['-1', '1.5', 'ten', '1441'])('refuses idle-timeout-minutes %p before downloading anything', async value => {
      when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue(value);
      await run();
      expect(core.setFailed).toHaveBeenCalledWith('idle-timeout-minutes must be a whole number of minutes from 0 (no idle timeout) to 1440');
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
    });

    it("puts the limits in detached mode's notice, where a program that joins over exec can find them", async () => {
      when(core.getInput).calledWith('detached').mockReturnValue('true');
      when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('15');
      when(core.getInput).calledWith('end-by').mockReturnValue('2099-01-02T13:30:00Z');
      uptermWithHelp(BOTH_FLAGS);
      await run();
      const notice = String(core.notice.mock.calls[0][0]);
      expect(notice).toMatch(/^SSH: ssh user@session123\.upterm\.dev\nIdle timeout: .* --idle-timeout 0 .*\nEnd time: the session ends at 2099-01-02T13:30:00Z, whoever is connected\.$/);
      // The wait loop's message stays the connect lines alone.
      expect(core.saveState).toHaveBeenCalledWith('message', 'SSH: ssh user@session123.upterm.dev');
    });

    it('says why upterm ended a session for its idle timeout', async () => {
      uptermWithHelp('', JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'idle_timeout', idleTimeout: '15m'}));
      await run();
      expect(infoLines()).toContain('upterm ended the session: its guests had gone, and nobody was connected for the idle timeout (15m) - see idle-timeout-minutes');
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('warns that upterm ended a session at its end time', async () => {
      uptermWithHelp('', JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'deadline', endAt: '2099-01-02T13:30:00Z'}));
      await run();
      expect(core.warning).toHaveBeenCalledWith('upterm ended the session at its end time (2099-01-02T13:30:00Z), set by end-by, whoever was connected');
    });

    describe("the session shell's rc file", () => {
      const {spawnSync} = jest.requireActual('child_process') as typeof import('child_process');
      const bashSyntaxError = (script: string) => spawnSync('bash', ['-n'], {input: script, encoding: 'utf8'}).stderr;
      const limited = {idleMinutes: 15, idleExplicit: false, endBy: '2099-01-02T13:30:00Z'};

      it('with limits, says what they are and defines keep-session, which claims the session after asking', () => {
        const {sessionRc} = require('.');
        const rc: string = sessionRc(limited);
        expect(rc).toContain('  keep-session  keep the session with nobody connected; ending it is then your job');
        expect(rc).toContain('the session ends after 15 minute(s) with nobody connected');
        expect(rc).toContain('The session ends at 2099-01-02T13:30:00Z, whoever is connected.');
        expect(rc).toContain('keep-session() {');
        expect(rc).toContain("read -r -p 'Keep the session? [y/N] ' reply");
        expect(rc).toContain('upterm session set "$UPTERM_SESSION_NAME" --idle-timeout 0');
        expect(rc).toContain('end-session() {');
      });

      it('without limits, has no keep-session', () => {
        const {sessionRc} = require('.');
        const rc: string = sessionRc({idleMinutes: 0, idleExplicit: true, endBy: ''});
        expect(rc).not.toContain('keep-session');
        expect(rc).not.toContain('The session ends at');
      });

      it('is valid bash, with and without limits', () => {
        const {sessionRc} = require('.');
        expect(bashSyntaxError(sessionRc(limited))).toBe('');
        expect(bashSyntaxError(sessionRc({idleMinutes: 0, idleExplicit: true, endBy: ''}))).toBe('');
      });

      it('is written with the limits the launch passes', async () => {
        when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
        when(core.getInput).calledWith('idle-timeout-minutes').mockReturnValue('7');
        uptermWithHelp(BOTH_FLAGS);
        await run();
        const {sessionRc} = require('.');
        expect(mockFs.writeFileSync).toHaveBeenCalledWith(path.join(UPTERM_DATA_DIR, 'config', 'session.bashrc'), sessionRc({idleMinutes: 7, idleExplicit: true, endBy: ''}), {mode: 0o600});
        expect(launchCall()).toMatch(/ --idle-timeout 7m -- \/bin\/bash --noprofile --norc /);
      });
    });
  });

  describe('upterm-repository and allow-exec', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host --detach'));

    /** A shell whose upterm answers `host --help` with helpText, and launches. */
    function uptermWithHelp(helpText: string): void {
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.40.1-exec.1\n';
        if (cmd.includes('upterm host --help')) return helpText;
        if (cmd.includes('upterm host')) return readySession();
        if (cmd.includes('session info')) return endedResponse;
        return '';
      });
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      fsWithoutExitFiles();
    });

    it('refuses an upterm-repository that is not OWNER/NAME, before downloading anything', async () => {
      when(core.getInput).calledWith('upterm-repository').mockReturnValue('https://evil.example/x');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith('upterm-repository must be a GitHub repository as OWNER/NAME, e.g. owenthereal/upterm');
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
    });

    it('launches with --allow-exec when the installed upterm has it', async () => {
      when(core.getInput).calledWith('allow-exec').mockReturnValue('true');
      uptermWithHelp('      --allow-exec   Let guests run commands without a terminal\n');
      await run();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(launchCall()).toMatch(/ --allow-exec( |$)/);
    });

    it('does not pass --allow-exec, or ask upterm about it, without allow-exec', async () => {
      uptermWithHelp('');
      await run();
      expect(launchCall()).not.toContain('--allow-exec');
      expect(mockedExecShellCommand.mock.calls.map(c => c[0])).not.toContainEqual(expect.stringContaining('--help'));
    });

    it('fails before the launch, naming where upterm came from, when the installed upterm has no --allow-exec', async () => {
      when(core.getInput).calledWith('allow-exec').mockReturnValue('true');
      uptermWithHelp('      --read-only   Let guests only watch\n');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('allow-exec needs an upterm with --allow-exec, and the one installed from owenthereal/upterm (upterm-version: latest) has none'));
      expect(launchCall()).toBeUndefined();
    });

    it('refuses allow-exec on Windows before downloading anything', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      when(core.getInput).calledWith('allow-exec').mockReturnValue('true');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith('allow-exec is not supported on Windows runners');
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
    });

    it('downloads from upterm-repository', async () => {
      when(core.getInput).calledWith('upterm-repository').mockReturnValue('glennpratt/upterm');
      when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.40.1-exec.1');
      uptermWithHelp('');
      await run();
      expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/glennpratt/upterm/releases/download/v0.40.1-exec.1/upterm_linux_amd64.tar.gz');
    });
  });

  describe('upterm version gate', () => {
    it('fails with an actionable message when the pinned upterm is too old', async () => {
      when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.31.0');
      mockedExecShellCommand.mockImplementation(async (cmd: string) => (cmd.includes('upterm version') ? 'Upterm version 0.31.0\n' : ''));

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('requires upterm >= v0.32.0 (found v0.31.0 in the one installed from owenthereal/upterm'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('owenthereal/action-upterm@v2.0.0'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('owenthereal/action-upterm@v1'));
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('upterm host'), expect.anything());
    });

    it('refuses a version string it cannot read instead of guessing', async () => {
      mockedExecShellCommand.mockImplementation(async (cmd: string) => (cmd.includes('upterm version') ? 'upterm dev build\n' : ''));

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Could not determine the version of the one installed from owenthereal/upterm'));
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('upterm host --detach'), expect.anything());
    });

    it('fails with a contextual message when the version check itself cannot run', async () => {
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) {
          throw new Error('Command failed with exit code 127: upterm version\nStderr: bash: upterm: command not found');
        }
        return '';
      });

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Failed to check the version of the one installed from owenthereal/upterm'));
    });
  });

  it('should handle the main loop for windows x64', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/latest/download/upterm_windows_amd64.tar.gz');
    expect(mockedToolCache.extractTar).toHaveBeenCalledWith(DOWNLOAD_PATH);
    expect(core.addPath).toHaveBeenCalledWith(EXTRACT_DIR);

    // Check dependency installation: upterm is copied onto the MSYS2 PATH (/usr/bin).
    expect(mockedExecShellCommand).toHaveBeenNthCalledWith(2, `cp '${EXTRACT_DIR}/upterm.exe' /usr/bin/upterm.exe`);

    expect(core.info).toHaveBeenCalledWith('Creating a new session. Connecting to upterm server ssh://myserver:22');
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('SSH command available as output'));
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  it('copies upterm into /usr/bin so it stays on PATH inside interactive MSYS2 sessions (windows)', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    // core.addPath(extractDir) only reaches the Node process and subsequent
    // (non-MSYS2) steps via GITHUB_PATH. The interactive SSH session spawns bash
    // login shells that re-source /etc/profile with the default
    // MSYS2_PATH_TYPE=minimal, which rebuilds PATH and drops the tool-cache dir.
    // /usr/bin is always on the minimal MSYS2 PATH (it's where bash lives), so
    // copying upterm.exe there keeps it reachable once the user connects.
    expect(mockedExecShellCommand).toHaveBeenCalledWith(`cp '${EXTRACT_DIR}/upterm.exe' /usr/bin/upterm.exe`);
  });

  it('should handle the main loop for linux x64', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/latest/download/upterm_linux_amd64.tar.gz');
    expect(mockedToolCache.extractTar).toHaveBeenCalledWith(DOWNLOAD_PATH);
    expect(core.addPath).toHaveBeenCalledWith(EXTRACT_DIR);

    expect(core.info).toHaveBeenCalledWith('Creating a new session. Connecting to upterm server ssh://myserver:22');
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('SSH command available as output'));
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  it('uses specified upterm version for linux downloads', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');
    when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.30.0');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/download/v0.30.0/upterm_linux_amd64.tar.gz');
  });

  it('uses specified upterm version for windows downloads', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');
    when(core.getInput).calledWith('upterm-version').mockReturnValue('v0.30.0');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/download/v0.30.0/upterm_windows_amd64.tar.gz');
  });

  it('should handle the main loop for linux arm64', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'arm64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/latest/download/upterm_linux_arm64.tar.gz');
    expect(mockedToolCache.extractTar).toHaveBeenCalledWith(DOWNLOAD_PATH);
    expect(core.addPath).toHaveBeenCalledWith(EXTRACT_DIR);

    expect(core.info).toHaveBeenCalledWith('Creating a new session. Connecting to upterm server ssh://myserver:22');
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('SSH command available as output'));
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  it('should handle the main loop for windows arm64', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'arm64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/latest/download/upterm_windows_arm64.tar.gz');
    expect(mockedToolCache.extractTar).toHaveBeenCalledWith(DOWNLOAD_PATH);
    expect(core.addPath).toHaveBeenCalledWith(EXTRACT_DIR);

    expect(mockedExecShellCommand).toHaveBeenNthCalledWith(2, `cp '${EXTRACT_DIR}/upterm.exe' /usr/bin/upterm.exe`);

    expect(core.info).toHaveBeenCalledWith('Creating a new session. Connecting to upterm server ssh://myserver:22');
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('SSH command available as output'));
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  it('error handling for unsupported linux arch', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'unknown'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Failed to install dependencies on linux: Error: Unsupported architecture for upterm: unknown. Only x64 and arm64 are supported.'));
  });

  it('error handling for unsupported windows arch', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'unknown'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Failed to install dependencies on win32: Error: Unsupported architecture for upterm: unknown. Only x64 and arm64 are supported.'));
  });

  it('downloads and installs the upterm tarball on macos (no Homebrew), then starts a session', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'darwin'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(mockedToolCache.downloadTool).toHaveBeenCalledWith('https://github.com/owenthereal/upterm/releases/latest/download/upterm_darwin_amd64.tar.gz');
    expect(mockedToolCache.extractTar).toHaveBeenCalledWith(DOWNLOAD_PATH);
    expect(core.addPath).toHaveBeenCalledWith(EXTRACT_DIR);

    expect(core.info).toHaveBeenCalledWith('Creating a new session. Connecting to upterm server ssh://myserver:22');
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('SSH command available as output'));
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  it('should handle invalid wait-timeout-minutes', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('invalid');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith('wait-timeout-minutes must be a valid positive integer not exceeding 1440 (24 hours)');
    // Saved before validation, so the post step cleans up rather than
    // re-running validation and reporting the same failure twice.
    expect(core.saveState).toHaveBeenCalledWith('isPost', 'true');
  });

  it('should handle wait-timeout-minutes exceeding 24 hours', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('1500'); // > 24 hours
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith('wait-timeout-minutes must be a valid positive integer not exceeding 1440 (24 hours)');
    expect(core.saveState).toHaveBeenCalledWith('isPost', 'true');
  });

  it('should handle missing upterm-server', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('upterm-server').mockReturnValue('');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');

    await run();

    expect(core.setFailed).toHaveBeenCalledWith('upterm-server is required');
    expect(core.saveState).toHaveBeenCalledWith('isPost', 'true');
  });

  it('should handle shell command failures during installation', async () => {
    // Only Windows still shells out during installDependencies (copying
    // upterm.exe onto the MSYS2 PATH); linux/darwin install nothing else, so
    // there is nothing left there for a shell command to fail.
    Object.defineProperty(process, 'platform', {
      value: 'win32'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');

    const shell = mockedExecShellCommand.getMockImplementation() as typeof mockedExecShellCommand;
    mockedExecShellCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/usr/bin/upterm.exe')) throw new Error('Installation failed');
      return shell(cmd);
    });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Failed to install dependencies on win32: Error: Installation failed'));
  });

  describe('an upterm already on PATH', () => {
    function uptermOnPath(version = '0.40.1-exec.2'): void {
      const shell = mockedExecShellCommand.getMockImplementation() as typeof mockedExecShellCommand;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'command -v upterm') return '/nix/store/abc-upterm/bin/upterm\n';
        if (cmd.includes('upterm version')) return `Upterm version ${version}\n`;
        return shell(cmd);
      });
    }

    it('is used, and nothing is downloaded, when upterm-version and upterm-repository are unset', async () => {
      uptermOnPath();

      await run();

      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(core.addPath).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Using the upterm on PATH (/nix/store/abc-upterm/bin/upterm)'));
      expect(mockedExecShellCommand).toHaveBeenCalledWith(expect.stringContaining('upterm host --detach'), expect.anything());
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('is not copied into MSYS2 on Windows: bash already finds it', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      uptermOnPath();

      await run();

      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('/usr/bin/upterm.exe'));
    });

    it.each([
      ['upterm-version', 'v0.40.1-exec.2'],
      ['upterm-repository', 'glennpratt/upterm']
    ])('is ignored when %s is set: that build is downloaded', async (input, value) => {
      uptermOnPath();
      when(core.getInput).calledWith(input).mockReturnValue(value);

      await run();

      expect(mockedExecShellCommand).not.toHaveBeenCalledWith('command -v upterm');
      expect(mockedToolCache.downloadTool).toHaveBeenCalled();
    });

    it('still has to pass the version gate, which names where it came from', async () => {
      uptermOnPath('0.31.0');

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('(found v0.31.0 in the upterm on PATH (/nix/store/abc-upterm/bin/upterm))'));
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('upterm host --detach'), expect.anything());
    });

    it('is named when it lacks a flag an input needs', async () => {
      uptermOnPath();
      when(core.getInput).calledWith('allow-exec').mockReturnValue('true');
      const shell = mockedExecShellCommand.getMockImplementation() as typeof mockedExecShellCommand;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => (cmd.includes('host --help') ? 'Usage: upterm host [flags]\n' : shell(cmd)));

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('the upterm on PATH (/nix/store/abc-upterm/bin/upterm) has none'));
    });
  });

  it('keeps polling when the session lookup keeps failing instead of ending the session', async () => {
    // A lookup that throws is UNKNOWN, not "gone". Ending the session here
    // would let a transient registry hiccup kill a live debugging session -
    // the exact failure this change exists to remove. The loop must exit by
    // another signal (here, the continue file) instead.
    Object.defineProperty(process, 'platform', {
      value: 'linux'
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64'
    });
    when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
    when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
    when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
    when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');

    // The launch succeeds; every monitoring lookup after it fails.
    let polls = 0;
    mockedExecShellCommand.mockImplementation((cmd: string) => {
      if (cmd.includes('upterm version')) return Promise.resolve('Upterm version v0.32.0\n');
      if (cmd.includes('upterm host')) return Promise.resolve(readySession());
      if (cmd.includes('session info')) {
        polls++;
        return Promise.reject(new Error('Command failed with exit code 1: connection refused'));
      }
      return Promise.resolve('success');
    });

    // The continue file appears only once several lookups have failed, so the
    // loop has to have survived them to reach it.
    mockFs.existsSync.mockImplementation((filePath: fs.PathLike) => {
      const pathStr = filePath.toString();
      if (pathStr.endsWith('continue')) return polls >= 4;
      return true;
    });

    await run();

    expect(polls).toBeGreaterThanOrEqual(4);
    expect(core.info).not.toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
  });

  describe('session lifecycle', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
    });

    it('names the upterm session and saves it for the post process', async () => {
      baselineShell(readySession(), endedResponse);

      await run();

      const launchCmd = mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));
      expect(launchCmd).toMatch(/--name gha-[0-9a-f]{8}/);
      expect(core.saveState).toHaveBeenCalledWith('sessionName', expect.stringMatching(/^gha-[0-9a-f]{8}$/));
    });

    it('ends monitoring on ended, including after a crash', async () => {
      // Ready first so startup succeeds, then ended - a terminal status supplied
      // during startup would fail readiness instead of exercising monitoring.
      // Without this the continue-file shortcut ends the loop before the terminal
      // response is ever read.
      fsWithoutExitFiles();
      baselineShell(readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'unknown', signal: 'SIGKILL'}));

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      expect(core.info).toHaveBeenCalledWith('Signal: SIGKILL');
    });

    it('ends monitoring on ending, separately from ended', async () => {
      // `ending` is the brief transitional state while the host still holds the
      // name. The sequence continues to `ended` so that, were `ending` not
      // terminal, the loop would still stop - and the lookup count shows which
      // response actually ended it. It carries its reason: an `ending` without
      // one is upterm's early write, which the wait gives time to be replaced.
      fsWithoutExitFiles();
      baselineShell(readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'ending', sessionId: 's1', reason: 'exited', exitCode: 0}), endedResponse);

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      // The launch itself consumes the ready response; one monitoring lookup
      // sees `ending` and stops there.
      expect(sessionInfoCalls()).toBe(1);
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('reports the exit code when monitoring sees the session end', async () => {
      fsWithoutExitFiles();
      baselineShell(readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'exited', exitCode: 1}));

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      expect(core.info).toHaveBeenCalledWith('Exit code: 1');
    });

    it('does not fail startup when the job summary cannot be written', async () => {
      // write() throws when GITHUB_STEP_SUMMARY is unset (older GHES, some
      // runner setups). The summary is a convenience; the session is already up.
      (core.summary.write as jest.Mock).mockRejectedValueOnce(new Error('Unable to find environment variable for $GITHUB_STEP_SUMMARY'));

      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.setOutput).toHaveBeenCalledWith('ssh-command', 'ssh user@session123.upterm.dev');
      expect(core.info).toHaveBeenCalledWith('SSH command available as output: ssh user@session123.upterm.dev');
      // Monitoring (waitForSession()) was reached and ended via the default continue file.
      expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
    });

    it('says the session ended, with its exit code, when the launch itself reports it ended', async () => {
      // What a misconfigured upterm-server produces: the session has already
      // ended by the time `upterm host --detach` returns. "did not start a
      // usable session" would send the user looking for the wrong problem.
      baselineShell(JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'connect_failed', exitCode: 1}));

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Upterm session ended before it became ready (status: ended)'));
      expect(core.setFailed).not.toHaveBeenCalledWith(expect.stringContaining('did not start a usable session'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('- Reason: connect_failed'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('- Exit code: 1'));
      // A terminal session has no admin socket to query; saying its admin query
      // "did not succeed" would contradict the headline.
      expect(core.setFailed).not.toHaveBeenCalledWith(expect.stringContaining('answered from its record only'));
      // The report describes the session the launch itself observed, not a
      // separate lookup that could disagree with it.
      expect(sessionInfoCalls()).toBe(0);
    });

    it('keeps the rest of the diagnostics when the upterm log cannot be read', async () => {
      // An unreadable log must cost only its own section. Unguarded, the fs
      // error escapes collectDiagnostics() and replaces the whole report.
      const logPath = '/runner/_temp/upterm-action-abc123/state/upterm/upterm.log';
      baselineShell(JSON.stringify({name: 'gha-3f9a1c05', status: 'ready', sessionId: 's1', logPath}));
      mockFs.readFileSync.mockImplementation((p: fs.PathOrFileDescriptor) => {
        if (String(p) === logPath) throw new Error(`EACCES: permission denied, open '${logPath}'`);
        return '{}';
      });

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining(`- Could not read upterm log (${logPath}): Error: EACCES: permission denied`));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Upterm did not start a usable session.'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('- Session status: ready'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('=== Troubleshooting Steps ==='));
    });

    it('ends monitoring on disconnected with its own message', async () => {
      fsWithoutExitFiles();
      baselineShell(readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'disconnected', sessionId: 's1'}));

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('lost its connection to the server'));
      // Distinct from the ordinary quit path on purpose: an unreachable session
      // and a session that exited are different things, and the logs have to
      // say which happened.
      expect(core.info).not.toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
    });

    it('reuses the readiness result in detached mode instead of re-querying', async () => {
      // A transient admin-query failure straight after readiness must not fail a
      // healthy session.
      when(core.getInput).calledWith('detached').mockReturnValue('true');
      // Detached mode returns before monitoring, so no terminal response is needed.
      baselineShell(readySession(), noDetail);

      await run();

      expect(core.saveState).toHaveBeenCalledWith('message', 'SSH: ssh user@session123.upterm.dev');
      expect(core.setFailed).not.toHaveBeenCalled();
    });
  });

  describe('detached mode', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', {
        value: 'linux'
      });
      Object.defineProperty(process, 'arch', {
        value: 'x64'
      });
      when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('');
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
      when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('');
      when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://myserver:22');
      when(core.getState).calledWith('isPost').mockReturnValue('');
    });

    it('should save state and set outputs then exit early', async () => {
      when(core.getInput).calledWith('detached').mockReturnValue('true');

      baselineShell(readySession());

      await run();

      expect(core.saveState).toHaveBeenCalledWith('isPost', 'true');
      expect(core.saveState).toHaveBeenCalledWith('message', expect.stringContaining('ssh user@session123.upterm.dev'));
      expect(core.setOutput).toHaveBeenCalledWith('ssh-command', 'ssh user@session123.upterm.dev');
      expect(core.info).toHaveBeenCalledWith('Detached mode: workflow will continue while upterm session is active');
    });

    it("puts upterm join above the ssh line in the notice and in the post step's wait message", async () => {
      when(core.getInput).calledWith('detached').mockReturnValue('true');
      baselineShell(readySession({joinCommand: JOIN_COMMAND}));

      await run();

      const lines = `Join: ${JOIN_COMMAND}\nSSH: ssh user@session123.upterm.dev`;
      expect(core.notice).toHaveBeenCalledWith(lines);
      expect(core.saveState).toHaveBeenCalledWith('message', lines);
    });

    it('should enter normal monitoring loop when detached is false', async () => {
      when(core.getInput).calledWith('detached').mockReturnValue('false');

      await run();

      expect(core.saveState).toHaveBeenCalledWith('isPost', 'true');
      // Detached mode is the only thing that saves a message for the post step.
      expect(core.saveState).not.toHaveBeenCalledWith('message', expect.anything());
      expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
    });

    it('should fail when the session never becomes usable', async () => {
      when(core.getInput).calledWith('detached').mockReturnValue('true');

      // "ready" straight from the record, with no connect string - never usable,
      // so the launch must fail with diagnostics rather than hand detached mode
      // a session nobody can reach.
      baselineShell(noDetail);

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Upterm did not start a usable session.'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Session name: gha-'));
      // Non-terminal and detail-less: the admin query should have answered, so
      // the report says it did not.
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('- Upterm answered from its record only; its admin query did not succeed'));
      expect(core.saveState).not.toHaveBeenCalledWith('message', expect.anything());
      // The launch's own output is what failed; no separate lookup was needed.
      expect(sessionInfoCalls()).toBe(0);
    });
  });

  describe('POST action', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', {
        value: 'linux'
      });
      Object.defineProperty(process, 'arch', {
        value: 'x64'
      });
    });

    it('keeps waiting when a lookup throws instead of reporting the session gone', async () => {
      // 'unknown' must not collapse into 'gone': a transient registry hiccup
      // ending a live debugging session is the failure this change removes.
      postState();
      let polls = 0;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (!cmd.includes('session info')) return '';
        polls++;
        throw new Error('Command failed with exit code 2\nStderr: registry unavailable');
      });
      mockFs.existsSync.mockImplementation(() => polls >= 5);

      await run();

      expect(core.info).not.toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
    });

    it('warns about a persistently failing lookup and keeps waiting', async () => {
      // 'unknown' ends nothing, so a lookup that fails on every iteration
      // leaves the loop with no exit but the continue file. core.debug is
      // invisible at default verbosity, so the only symptom was a log that
      // never moved. The failure just has to be VISIBLE.
      postState();

      let polls = 0;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (!cmd.includes('session info')) return '';
        polls++;
        throw new Error('Command failed with exit code 2\nStderr: registry unavailable');
      });
      // Run past the 12th consecutive failure so the periodic repeat warning fires.
      mockFs.existsSync.mockImplementation(() => polls >= 18);

      await run();

      expect(polls).toBeGreaterThanOrEqual(18);
      // Loud, and it names the actual error rather than just "unknown".
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not query the upterm session (attempt 1)'));
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'));
      const lookupWarnings = core.warning.mock.calls.filter(c => String(c[0]).includes('Could not query the upterm session'));
      // First failure, then periodically - not once per poll, which would bury
      // the log it exists to make readable.
      expect(lookupWarnings.length).toBeGreaterThanOrEqual(2);
      expect(lookupWarnings.length).toBeLessThan(polls);
      // An unknown is never read as the session having ended by its timeout.
      expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('Timed out waiting for client to connect'));
    });

    it('reaches teardown via the normal exit when the post-step lookup keeps failing', async () => {
      // pollSession() swallows the lookup failure into 'unknown', so this loop
      // exits normally (via the continue file), not via an exception. It does
      // NOT exercise the finally - see the next test for that.
      postState();
      let polls = 0;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (!cmd.includes('session info')) return '';
        polls++;
        throw new Error('Command failed with exit code 2\nStderr: registry unavailable');
      });
      // A thrown lookup is UNKNOWN, which ends nothing - so the loop needs
      // the continue file to end, or this test would never return.
      mockFs.existsSync.mockImplementation(() => polls >= 3);

      await run();

      expect(mockFs.rmSync).toHaveBeenCalledWith('/runner/_temp/upterm-action-abc', {recursive: true, force: true});
    });

    it('tears down even when the post loop throws', async () => {
      // pollSession() and the continue-file check both swallow their own
      // failures, so the loop's sleep rejecting stands in for anything
      // unexpected that escapes the try. This is the case the try/finally
      // exists for: without it, deleting the finally and simply appending
      // finalizeSession() after the loop would never run, because the loop
      // itself never returns normally.
      postState();
      fsWithoutExitFiles();
      mockedSleep.mockRejectedValue(new Error('unexpected failure in the wait'));

      await run();

      expect(mockFs.rmSync).toHaveBeenCalledWith('/runner/_temp/upterm-action-abc', {recursive: true, force: true});
      expect(mockFs.rmSync).toHaveBeenCalledWith('/runner/_temp/upterm-rt-abc', {recursive: true, force: true});
    });

    it('does not fail the job when cleanup cannot remove a directory', async () => {
      // On Windows the upterm process can still be releasing its own open
      // handle on state/upterm/upterm.log a moment after stop; rmSync
      // defaults to maxRetries 0, so EBUSY must not turn a successful debug
      // session into a failed job.
      postState();
      mockFs.rmSync.mockImplementation(() => {
        throw new Error('EBUSY: resource busy or locked');
      });

      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('should wait for session and exit when the session ends', async () => {
      when(core.getState).calledWith('isPost').mockReturnValue('true');
      when(core.getState).calledWith('message').mockReturnValue('SSH: ssh user@session.upterm.dev');
      when(core.getState).calledWith('sessionName').mockReturnValue('gha-3f9a1c05');
      when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('1');

      mockFs.existsSync.mockImplementation((path: fs.PathLike) => {
        const pathStr = path.toString();
        if (pathStr === '/continue' || pathStr.includes('continue')) {
          return false;
        }
        return true;
      });
      baselineShell(endedResponse);

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      expect(core.info).toHaveBeenCalledWith('Reason: session_ended');
    });

    it('should return early when not in detached mode', async () => {
      when(core.getState).calledWith('isPost').mockReturnValue('true');
      when(core.getState).calledWith('message').mockReturnValue('');

      await run();

      expect(core.debug).not.toHaveBeenCalledWith('Waiting for session to end');
      expect(mockedExecShellCommand).not.toHaveBeenCalled();
    });

    it('should exit when continue file is created', async () => {
      when(core.getState).calledWith('isPost').mockReturnValue('true');
      when(core.getState).calledWith('message').mockReturnValue('SSH: ssh user@session.upterm.dev');
      when(core.getState).calledWith('sessionName').mockReturnValue('gha-3f9a1c05');
      when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('10');

      mockFs.existsSync.mockReturnValue(true);
      baselineShell(readySession());

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
    });
  });

  describe('continue file', () => {
    // Issue #10: a continue file outlives the session it resumed - into a later
    // action-upterm step in the same job, and on a self-hosted runner into
    // later jobs - and must not end a new session's wait before anyone joins.
    const RESUMED = "Exiting debugging session because '/continue' file was created";
    const ignored = (paths: string) => `Ignoring ${paths}: it was there before this session started. Touch it again to resume the workflow.`;
    const IGNORED = ignored('/continue');
    const originalWorkspace = process.env.GITHUB_WORKSPACE;
    // Built the way the action builds it: path.join uses the real host's
    // separators whatever process.platform is mocked to, so on a Windows runner
    // this is \work\continue.
    const WORKSPACE_CONTINUE = path.join('/work', 'continue');
    // The session up for `polls` lookups, then ended: a wait that fails to
    // resume ends on its own instead of spinning for ever on the mocked sleep.
    const readyThenEnded = (polls: number) => [...Array(polls).fill(readySession()), endedResponse];

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      process.env.GITHUB_WORKSPACE = '/work';
    });

    afterEach(() => {
      if (originalWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
      else process.env.GITHUB_WORKSPACE = originalWorkspace;
    });

    it('saves the continue files as they were at launch, for the post step', async () => {
      continueFiles({'/continue': 5});
      baselineShell(readySession(), endedResponse);

      await run();

      expect(core.saveState).toHaveBeenCalledWith('continueFilesAtLaunch', JSON.stringify({'/continue': 5, [WORKSPACE_CONTINUE]: null}));
    });

    it('ignores a continue file left from before the launch, and says so once', async () => {
      continueFiles({'/continue': 5});
      baselineShell(readySession(), readySession(), readySession(), endedResponse);

      await run();

      expect(core.info).not.toHaveBeenCalledWith(RESUMED);
      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      // A warning: the user may have created it on purpose, and needs to see why
      // it no longer resumes anything.
      expect(core.warning.mock.calls.filter(c => c[0] === IGNORED)).toHaveLength(1);
    });

    it('resumes once a left-over continue file is touched again', async () => {
      // `touch` refreshes the mtime of a file that is already there.
      continueFiles({'/continue': () => (sessionInfoCalls() >= 3 ? 6 : 5)});
      baselineShell(readySession(), ...readyThenEnded(4));

      await run();

      expect(sessionInfoCalls()).toBe(3);
      expect(core.info).toHaveBeenCalledWith(RESUMED);
    });

    it('goes by whether the file changed, not by the clock', async () => {
      // A leftover dated in the future (a clock since corrected, touch -d) is
      // still a leftover; a touch dated in the past (an NFS server's clock
      // behind the runner's, cp -p) is still a touch.
      const future = Date.now() + 86_400_000;
      continueFiles({'/continue': () => (sessionInfoCalls() >= 2 ? 1_000 : future)});
      baselineShell(readySession(), ...readyThenEnded(4));

      await run();

      expect(sessionInfoCalls()).toBe(2);
      expect(core.info).toHaveBeenCalledWith(RESUMED);
    });

    it('treats $GITHUB_WORKSPACE/continue the same way', async () => {
      continueFiles({'/continue': 5, [WORKSPACE_CONTINUE]: () => (sessionInfoCalls() >= 2 ? 8 : 7)});
      baselineShell(readySession(), ...readyThenEnded(4));

      await run();

      expect(core.warning).toHaveBeenCalledWith(ignored(`/continue and ${WORKSPACE_CONTINUE}`));
      expect(sessionInfoCalls()).toBe(2);
      expect(core.info).toHaveBeenCalledWith(RESUMED);
    });

    it('keeps waiting when a continue file cannot be read', async () => {
      // An fs error (EIO, ELOOP, ESTALE on NFS) says nothing about the session,
      // so - like a failed lookup - it must not end the wait, or fail the step
      // and have teardown stop a session a guest may be using.
      mockFs.statSync.mockImplementation(() => {
        throw Object.assign(new Error("EIO: i/o error, stat '/continue'"), {code: 'EIO'});
      });
      baselineShell(readySession(), readySession(), endedResponse);

      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
    });

    it("in detached mode's post step, ignores a continue file unchanged since main's launch", async () => {
      postState({continueFilesAtLaunch: JSON.stringify({'/continue': 5, [WORKSPACE_CONTINUE]: null})});
      continueFiles({'/continue': 5});
      baselineShell(endedResponse);

      await run();

      expect(core.info).not.toHaveBeenCalledWith(RESUMED);
      expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
      expect(core.warning).toHaveBeenCalledWith(IGNORED);
    });

    it("in detached mode's post step, honors a continue file that appeared during the job", async () => {
      // Measured from the launch, not from the post step: a guest who touched
      // it mid-job, or a later step, has already said not to wait.
      postState({continueFilesAtLaunch: JSON.stringify({'/continue': 5, [WORKSPACE_CONTINUE]: null})});
      continueFiles({'/continue': 5, [WORKSPACE_CONTINUE]: 9});
      baselineShell(...readyThenEnded(1));

      await run();

      expect(core.info).toHaveBeenCalledWith(RESUMED);
    });

    it("in detached mode's post step, counts any continue file when main's snapshot cannot be read", async () => {
      postState({continueFilesAtLaunch: 'not json'});
      continueFiles({'/continue': 5});
      baselineShell(...readyThenEnded(1));

      await run();

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(RESUMED);
    });
  });

  describe('launch', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));

    beforeEach(() => {
      fsWithoutExitFiles();
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) return readySession();
        if (cmd.includes('session info')) return endedResponse;
        return '';
      });
    });

    it('starts the session with upterm host --detach and nothing else', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      await run();
      const cmd = launchCall();
      expect(cmd).toMatch(/^upterm host --detach --accept --output json --name gha-[0-9a-f]{8} --known-hosts '[^']+' --server 'ssh:\/\/myserver:22'$/);
      const all = mockedExecShellCommand.mock.calls.map(c => c[0]).join('\n');
      expect(all).not.toMatch(/tmux|ssh-keygen|Invoke-CimMethod/);
      expect(mockFs.appendFileSync).not.toHaveBeenCalledWith(expect.stringContaining('.ssh'), expect.anything());
    });

    it('authorizes each allowed user as github:NAME', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('limit-access-to-users').mockReturnValue("alice, o'brien");
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('true');
      await run();
      const cmd = launchCall() as string;
      expect(cmd).toContain("--authorized-user 'github:alice'");
      expect(cmd).toContain("--authorized-user 'github:o'\\''brien'");
      expect(cmd).not.toContain('--github-user');
    });

    it('hosts MSYS2 login bash on Windows, as v1 did', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      await run();
      expect(launchCall()).toMatch(/ -- bash -l$/);
    });

    it('places --join-timeout before -- bash -l on Windows, so bash never sees it', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('5');
      await run();
      expect(launchCall()).toMatch(/ --join-timeout 5m -- bash -l$/);
    });

    it('publishes the ssh command from the launch output without polling for readiness', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      await run();
      expect(core.setOutput).toHaveBeenCalledWith('ssh-command', 'ssh user@session123.upterm.dev');
      const launchIndex = mockedExecShellCommand.mock.calls.findIndex(c => c[0].includes('upterm host'));
      const firstInfo = mockedExecShellCommand.mock.calls.findIndex(c => c[0].includes('session info'));
      expect(firstInfo).toBeGreaterThan(launchIndex);
    });

    it("publishes upterm's join command beside the ssh command, Join first, when upterm offers one", async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.38.0\n';
        if (cmd.includes('upterm host')) return readySession({joinCommand: JOIN_COMMAND});
        if (cmd.includes('session info')) return endedResponse;
        return '';
      });
      await run();
      expect(core.setOutput).toHaveBeenCalledWith('join-command', JOIN_COMMAND);
      expect(core.setOutput).toHaveBeenCalledWith('ssh-command', 'ssh user@session123.upterm.dev');
      expect(core.info.mock.calls.map(c => String(c[0])).filter(l => l.includes('available as output'))).toEqual([`Join command available as output: ${JOIN_COMMAND}`, 'SSH command available as output: ssh user@session123.upterm.dev']);
      expect(summaryCalls()).toEqual([
        ['addHeading', 'Upterm SSH Connection'],
        ['addRaw', 'Join:', true],
        ['addCodeBlock', JOIN_COMMAND, 'bash'],
        ['addRaw', 'SSH:', true],
        ['addCodeBlock', 'ssh user@session123.upterm.dev', 'bash'],
        ['addRaw', `\n\nConnect with: <code>${JOIN_COMMAND}</code> or <code>ssh user@session123.upterm.dev</code>`]
      ]);
    });

    it('publishes the ssh command alone, with no join-command output, when upterm offers no join command', async () => {
      // upterm before v0.38.0, or a ws/wss relay behind a path.
      Object.defineProperty(process, 'platform', {value: 'linux'});
      await run();
      expect(core.setOutput).not.toHaveBeenCalledWith('join-command', expect.anything());
      expect(core.info.mock.calls.map(c => String(c[0])).filter(l => l.includes('available as output'))).toEqual(['SSH command available as output: ssh user@session123.upterm.dev']);
      expect(summaryCalls()).toEqual([
        ['addHeading', 'Upterm SSH Connection'],
        ['addCodeBlock', 'ssh user@session123.upterm.dev', 'bash'],
        ['addRaw', '\n\nConnect with: <code>ssh user@session123.upterm.dev</code>']
      ]);
    });

    it('accepts a launch that answers reconnecting with an ssh command and no tunnel fields, and publishes the command', async () => {
      // upterm's printStarted reports the record's status as the daemon last
      // published it: a tunnel lost just before readiness leaves "reconnecting"
      // standing, with the connect string that works again once it is back, and
      // none of the tunnel fields (spawned.go:300-333).
      Object.defineProperty(process, 'platform', {value: 'linux'});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) return readySession({status: 'reconnecting'});
        if (cmd.includes('session info')) return endedResponse;
        return '';
      });
      await run();
      expect(core.setOutput).toHaveBeenCalledWith('ssh-command', 'ssh user@session123.upterm.dev');
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('reports upterm’s own error and the session diagnostics when the launch fails', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) throw new Error('Command failed with exit code 1\nStderr: Error: session gha-x could not start: dial tcp: connection refused');
        if (cmd.includes('session info')) return JSON.stringify({name: 'gha-x', status: 'ended', reason: 'startup_failed'});
        return '';
      });
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('startup_failed'));
      expect(core.setFailed).not.toHaveBeenCalledWith(expect.stringMatching(/tmux/i));
    });

    it('fails when upterm reports a session with no ssh command', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) return noDetail;
        if (cmd.includes('session info')) return noDetail;
        return '';
      });
      await run();
      expect(core.setFailed).toHaveBeenCalled();
    });

    it('fails when the launch itself reports a terminal status, even with an ssh command, and never publishes it', async () => {
      // upterm's printStarted can report "disconnected" (the record's status
      // the instant the tunnel dropped) alongside a claim that still carries
      // an sshCommand (host/api response captured moments earlier) -
      // spawned.go:298-327. A connect string for a session already gone can
      // never connect, so a terminal status must fail the run even though
      // sshCommand is non-empty.
      Object.defineProperty(process, 'platform', {value: 'linux'});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) return JSON.stringify({name: 'gha-x', status: 'disconnected', sshCommand: 'ssh x@y', joinCommand: 'upterm join ssh://x@y'});
        if (cmd.includes('session info')) return JSON.stringify({name: 'gha-x', status: 'disconnected', sshCommand: 'ssh x@y', joinCommand: 'upterm join ssh://x@y'});
        return '';
      });
      await run();
      expect(core.setFailed).toHaveBeenCalled();
      expect(core.setOutput).not.toHaveBeenCalledWith('ssh-command', expect.anything());
      expect(core.setOutput).not.toHaveBeenCalledWith('join-command', expect.anything());
    });
  });

  describe('limit-access-to-actor', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));
    const originalTriggeringActor = process.env.GITHUB_TRIGGERING_ACTOR;

    // github.context reads GITHUB_ACTOR once, when the action is loaded, so the
    // actor is set on the loaded instance; GITHUB_TRIGGERING_ACTOR is read by
    // the run itself.
    function actors(actor: string, triggeringActor: string): void {
      require('@actions/github').context.actor = actor;
      process.env.GITHUB_TRIGGERING_ACTOR = triggeringActor;
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      fsWithoutExitFiles();
      baselineShell(readySession(), endedResponse);
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('true');
    });

    afterEach(() => {
      if (originalTriggeringActor === undefined) delete process.env.GITHUB_TRIGGERING_ACTOR;
      else process.env.GITHUB_TRIGGERING_ACTOR = originalTriggeringActor;
    });

    it('also authorizes whoever triggered this attempt, so a re-run is joinable by the person who re-ran it', async () => {
      actors('alice', 'bob');
      await run();
      const cmd = launchCall() as string;
      expect(cmd).toContain("--authorized-user 'github:alice'");
      expect(cmd).toContain("--authorized-user 'github:bob'");
    });

    it('leaves a bot actor out: it has no SSH keys, and upterm refuses to start on a user it cannot fetch', async () => {
      actors('dependabot[bot]', 'evgeni');
      await run();
      const cmd = launchCall() as string;
      expect(cmd).toContain("--authorized-user 'github:evgeni'");
      expect(cmd).not.toContain('dependabot');
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('starts nothing when only bots are left, rather than a session anyone could join', async () => {
      actors('dependabot[bot]', 'dependabot[bot]');
      await run();
      expect(launchCall()).toBeUndefined();
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('limit-access-to-users'));
    });

    it('passes a bot named in limit-access-to-users through to upterm, which rejects it loudly', async () => {
      // Only actors are filtered. Dropping an explicit entry could leave the
      // list empty with limit-access-to-actor off - an open session.
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('false');
      when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('renovate[bot]');
      await run();
      expect(launchCall()).toContain("--authorized-user 'github:renovate[bot]'");
    });
  });

  describe('hosted shell', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      fsWithoutExitFiles();
      baselineShell(readySession(), endedResponse);
    });

    it('with inherit-path, hosts a bash that reads no startup files, so nothing resets PATH', async () => {
      when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
      await run();
      expect(launchCall()).toMatch(/ -- \/bin\/bash --noprofile --norc '[^']*\/config\/session\.sh' '[^']*\/config\/session\.bashrc'$/);
    });

    it("hosts a loop that restarts the shell, so nothing that ends the shell ends the session, and gives the shell the action's rc file", async () => {
      when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
      await run();
      const {sessionRc, SESSION_LOOP} = require('.');
      const SESSION_RC = sessionRc({idleMinutes: 0, idleExplicit: true, endBy: ''});
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(path.join(UPTERM_DATA_DIR, 'config', 'session.bashrc'), SESSION_RC, {mode: 0o600});
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(path.join(UPTERM_DATA_DIR, 'config', 'session.sh'), SESSION_LOOP, {mode: 0o600});
      expect(SESSION_LOOP).toContain('set -m');
      expect(SESSION_LOOP).toContain('/bin/bash --noprofile --rcfile "$1" -i');
      expect(SESSION_RC).not.toMatch(/PATH=/);
      expect(SESSION_RC).toContain('end-session() {');
      expect(SESSION_RC).toContain('upterm session stop "$UPTERM_SESSION_NAME"');
      expect(SESSION_RC).toContain('~.            leave');
      expect(SESSION_RC).toContain('${UPTERM_SESSION_NAME:-}');
    });

    it('places --join-timeout before the hosted bash, so bash never sees it', async () => {
      when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
      when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('5');
      await run();
      expect(launchCall()).toMatch(/ --join-timeout 5m -- \/bin\/bash --noprofile --norc '[^']*\/session\.sh' '[^']*\/session\.bashrc'$/);
    });

    it('hosts default-shell over inherit-path', async () => {
      when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
      when(core.getInput).calledWith('default-shell').mockReturnValue(' /opt/env/bin/bash ');
      await run();
      expect(launchCall()).toMatch(/ -- '\/opt\/env\/bin\/bash'$/);
    });

    it('hosts default-shell on Windows too, instead of login bash', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      when(core.getInput).calledWith('default-shell').mockReturnValue('/usr/bin/zsh');
      await run();
      expect(launchCall()).toMatch(/ -- '\/usr\/bin\/zsh'$/);
    });

    it('keeps MSYS2 login bash on Windows with inherit-path', async () => {
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      when(core.getInput).calledWith('inherit-path').mockReturnValue('true');
      await run();
      expect(launchCall()).toMatch(/ -- bash -l$/);
    });
  });

  describe('GitHub Enterprise Server', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));
    const originalServerUrl = process.env.GITHUB_SERVER_URL;
    let paginate: jest.Mock;

    function keysFor(byUser: Record<string, string[] | Error>): void {
      paginate.mockImplementation(async (_route: unknown, {username}: {username: string}) => {
        const keys = byUser[username];
        if (keys instanceof Error) throw keys;
        return (keys ?? []).map(key => ({key}));
      });
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      fsWithoutExitFiles();
      baselineShell(readySession(), endedResponse);
      process.env.GITHUB_SERVER_URL = 'https://ghe.example.com';
      when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('alice,bob');
      when(core.getInput).calledWith('github-token').mockReturnValue('ghs_token');
      paginate = jest.fn();
      require('@actions/github').getOctokit.mockReturnValue({paginate, rest: {users: {listPublicKeysForUser: 'listPublicKeysForUser'}}});
    });

    afterEach(() => {
      if (originalServerUrl === undefined) delete process.env.GITHUB_SERVER_URL;
      else process.env.GITHUB_SERVER_URL = originalServerUrl;
    });

    it("fetches each user's keys with github-token and hands upterm an authorized_keys file", async () => {
      keysFor({alice: ['ssh-ed25519 AAAAalice'], bob: ['ssh-rsa AAAAbob1', 'ssh-ed25519 AAAAbob2']});
      await run();

      expect(require('@actions/github').getOctokit).toHaveBeenCalledWith('ghs_token');
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(
        path.join(UPTERM_DATA_DIR, 'config', 'authorized_keys'),
        'ssh-ed25519 AAAAalice alice@ghe.example.com\nssh-rsa AAAAbob1 bob@ghe.example.com\nssh-ed25519 AAAAbob2 bob@ghe.example.com\n',
        {mode: 0o600}
      );
      const cmd = launchCall() as string;
      expect(cmd).toMatch(/--authorized-keys '[^']*\/config\/authorized_keys'/);
      expect(cmd).not.toContain('--authorized-user');
      // Never on the command line, where the debug log would print it.
      expect(cmd).not.toContain('ghs_token');
    });

    it('fails without launching when a user has no keys, rather than authorize only the rest', async () => {
      keysFor({alice: ['ssh-ed25519 AAAAalice'], bob: []});
      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('bob: no public SSH keys on ghe.example.com'));
      expect(launchCall()).toBeUndefined();
    });

    it('fails without launching when a lookup fails', async () => {
      keysFor({alice: new Error('Not Found'), bob: ['ssh-rsa AAAAbob']});
      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('alice: Error: Not Found'));
      expect(launchCall()).toBeUndefined();
    });

    it('without a token, names the instance in --authorized-user and warns', async () => {
      when(core.getInput).calledWith('github-token').mockReturnValue('');
      const {GITHUB_TOKEN, GH_TOKEN} = process.env;
      delete process.env.GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
      try {
        await run();
      } finally {
        if (GITHUB_TOKEN !== undefined) process.env.GITHUB_TOKEN = GITHUB_TOKEN;
        if (GH_TOKEN !== undefined) process.env.GH_TOKEN = GH_TOKEN;
      }

      const cmd = launchCall() as string;
      expect(cmd).toContain("--authorized-user 'github:alice@ghe.example.com'");
      expect(cmd).toContain("--authorized-user 'github:bob@ghe.example.com'");
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('No github-token for ghe.example.com'));
    });

    it.each([
      ['GHES', 'https://ghe.example.com'],
      ['github.com', 'https://github.com']
    ])('on %s, launches upterm without INPUT_GITHUB-TOKEN in its environment, which the daemon hands to guests', async (_label, serverUrl) => {
      process.env.GITHUB_SERVER_URL = serverUrl;
      process.env['INPUT_GITHUB-TOKEN'] = 'ghs_token';
      keysFor({alice: ['ssh-ed25519 AAAAalice'], bob: ['ssh-rsa AAAAbob']});
      let tokenAtLaunch: string | undefined = 'not launched';
      const shell = mockedExecShellCommand.getMockImplementation() as typeof mockedExecShellCommand;
      mockedExecShellCommand.mockImplementation(async (cmd: string, ...rest) => {
        if (cmd.includes('upterm host')) tokenAtLaunch = process.env['INPUT_GITHUB-TOKEN'];
        return shell(cmd, ...rest);
      });
      try {
        await run();
      } finally {
        delete process.env['INPUT_GITHUB-TOKEN'];
      }

      expect(launchCall()).toBeDefined();
      expect(tokenAtLaunch).toBeUndefined();
    });

    it('leaves github.com to upterm', async () => {
      process.env.GITHUB_SERVER_URL = 'https://github.com';
      await run();

      expect(paginate).not.toHaveBeenCalled();
      expect(launchCall()).toContain("--authorized-user 'github:alice'");
    });
  });

  describe('authorized-keys', () => {
    const launchCall = () => mockedExecShellCommand.mock.calls.map(c => c[0]).find(c => c.includes('upterm host'));
    const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAy/GiQFcrTNnpzSUtTl12cyt37vfbvrEdKaf8ecax+X';
    const KEY_FP = 'SHA256:lU9WFexw0j6kEkGZX1gAa409ITCNKW9EE1S8F5zdOxY';
    const AUTHORIZED_KEYS = path.join(UPTERM_DATA_DIR, 'config', 'authorized_keys');
    const originalServerUrl = process.env.GITHUB_SERVER_URL;
    const originalTriggeringActor = process.env.GITHUB_TRIGGERING_ACTOR;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      fsWithoutExitFiles();
      baselineShell(readySession(), endedResponse);
      process.env.GITHUB_SERVER_URL = 'https://github.com';
      when(core.getInput).calledWith('authorized-keys').mockReturnValue(`${KEY} agent-run-1\n`);
    });

    afterEach(() => {
      if (originalServerUrl === undefined) delete process.env.GITHUB_SERVER_URL;
      else process.env.GITHUB_SERVER_URL = originalServerUrl;
      if (originalTriggeringActor === undefined) delete process.env.GITHUB_TRIGGERING_ACTOR;
      else process.env.GITHUB_TRIGGERING_ACTOR = originalTriggeringActor;
    });

    it('alone, restricts the session to those keys through an authorized_keys file, and logs their fingerprints', async () => {
      await run();

      expect(mockFs.writeFileSync).toHaveBeenCalledWith(AUTHORIZED_KEYS, `${KEY} agent-run-1\n`, {mode: 0o600});
      const cmd = launchCall() as string;
      expect(cmd).toMatch(/--authorized-keys '[^']*\/config\/authorized_keys'/);
      expect(cmd).not.toContain('--authorized-user');
      // The key itself stays off the command line.
      expect(cmd).not.toContain('AAAAC3Nza');
      expect(core.info).toHaveBeenCalledWith(`Authorizing a key from authorized-keys: ${KEY_FP} (agent-run-1)`);
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('adds to the actor on github.com: upterm lets in a guest that either allows', async () => {
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('true');
      require('@actions/github').context.actor = 'alice';
      process.env.GITHUB_TRIGGERING_ACTOR = 'alice';
      await run();

      const cmd = launchCall() as string;
      expect(cmd).toContain("--authorized-user 'github:alice'");
      expect(cmd).toMatch(/--authorized-keys '[^']*\/config\/authorized_keys'/);
    });

    it('starts a session for its keys when limit-access-to-actor leaves only bots', async () => {
      when(core.getInput).calledWith('limit-access-to-actor').mockReturnValue('true');
      require('@actions/github').context.actor = 'dependabot[bot]';
      process.env.GITHUB_TRIGGERING_ACTOR = 'dependabot[bot]';
      await run();

      const cmd = launchCall() as string;
      expect(cmd).toMatch(/--authorized-keys '[^']*\/config\/authorized_keys'/);
      expect(cmd).not.toContain('--authorized-user');
      expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining('No upterm session started'));
    });

    it("goes in the same file as the users' keys fetched on GHES", async () => {
      process.env.GITHUB_SERVER_URL = 'https://ghe.example.com';
      when(core.getInput).calledWith('limit-access-to-users').mockReturnValue('alice');
      when(core.getInput).calledWith('github-token').mockReturnValue('ghs_token');
      const paginate = jest.fn(async () => [{key: 'ssh-ed25519 AAAAalice'}]);
      require('@actions/github').getOctokit.mockReturnValue({paginate, rest: {users: {listPublicKeysForUser: 'listPublicKeysForUser'}}});
      await run();

      expect(mockFs.writeFileSync).toHaveBeenCalledWith(AUTHORIZED_KEYS, `ssh-ed25519 AAAAalice alice@ghe.example.com\n${KEY} agent-run-1\n`, {mode: 0o600});
      expect((launchCall() as string).match(/--authorized-keys/g)).toHaveLength(1);
    });

    it('fails before anything is downloaded for a line that is not a public key', async () => {
      when(core.getInput).calledWith('authorized-keys').mockReturnValue('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----');
      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('authorized-keys holds a private key'));
      expect(core.setFailed).not.toHaveBeenCalledWith(expect.stringContaining('b3BlbnNz'));
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(launchCall()).toBeUndefined();
    });

    it('unset, writes no authorized_keys file and leaves an unrestricted launch as it was', async () => {
      when(core.getInput).calledWith('authorized-keys').mockReturnValue('');
      await run();

      expect(mockFs.writeFileSync).not.toHaveBeenCalledWith(AUTHORIZED_KEYS, expect.anything(), expect.anything());
      expect(launchCall()).not.toContain('--authorized-keys');
    });
  });

  describe('wait step', () => {
    const handoff = {
      name: 'gha-3f9a1c05',
      xdg: {runtime: '/rt', state: '/state', config: '/config'},
      continueFilesAtLaunch: {'/continue': 1000},
      message: 'SSH: ssh user@session123.upterm.dev'
    };

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('wait-for-session').mockReturnValue('true');
      when(core.getInput).calledWith('timeout-minutes').mockReturnValue('');
      process.env.UPTERM_ACTION_DETACHED_SESSION = JSON.stringify(handoff);
    });

    afterEach(() => {
      delete process.env.UPTERM_ACTION_DETACHED_SESSION;
      jest.restoreAllMocks();
    });

    it('detached mode hands the wait step its session, XDG directories, launch snapshot and message', async () => {
      delete process.env.UPTERM_ACTION_DETACHED_SESSION;
      when(core.getInput).calledWith('wait-for-session').mockReturnValue('');
      when(core.getInput).calledWith('detached').mockReturnValue('true');
      fsWithoutExitFiles();
      continueFiles({'/continue': 42});
      baselineShell(readySession());

      await run();

      const [name, value] = core.exportVariable.mock.calls.find(c => c[0] === 'UPTERM_ACTION_DETACHED_SESSION') ?? [];
      expect(name).toBe('UPTERM_ACTION_DETACHED_SESSION');
      const exported = JSON.parse(value as string);
      expect(exported.name).toMatch(/^gha-[0-9a-f]{8}$/);
      expect(exported.xdg.runtime).toBe(process.env.XDG_RUNTIME_DIR);
      expect(exported.xdg.state).toBe(process.env.XDG_STATE_HOME);
      expect(exported.continueFilesAtLaunch['/continue']).toBe(42);
      expect(exported.message).toContain('ssh user@session123.upterm.dev');
    });

    it('does nothing when no detached session was started in the job', async () => {
      delete process.env.UPTERM_ACTION_DETACHED_SESSION;
      await run();

      expect(mockedExecShellCommand).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it("waits on the main step's session, in its directories, until it ends - and never launches or stops one", async () => {
      continueFiles({});
      baselineShell(readySession(), endedResponse);

      await run();

      const cmds = mockedExecShellCommand.mock.calls.map(c => c[0]);
      expect(cmds.filter(c => c.includes("session info 'gha-3f9a1c05'")).length).toBe(2);
      expect(cmds.some(c => c.includes('upterm host') || c.includes('session stop') || c.includes('session set'))).toBe(false);
      expect(process.env.XDG_RUNTIME_DIR).toBe('/rt');
      expect(process.env.XDG_STATE_HOME).toBe('/state');
      expect(core.saveState).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('releases on a continue file touched since the launch, leaving the session running', async () => {
      continueFiles({'/continue': 2000});
      baselineShell(readySession());

      await run();

      expect(core.info).toHaveBeenCalledWith("Exiting debugging session because '/continue' file was created");
      expect(sessionInfoCalls()).toBe(0);
    });

    it('ignores a continue file unchanged since the launch', async () => {
      continueFiles({'/continue': 1000});
      baselineShell(readySession(), endedResponse);

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('it was there before this session started'));
      expect(sessionInfoCalls()).toBe(2);
    });

    it('stops waiting after timeout-minutes, and says the session is still running', async () => {
      when(core.getInput).calledWith('timeout-minutes').mockReturnValue('1');
      continueFiles({});
      baselineShell(readySession());
      jest
        .spyOn(Date, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValue(60_000 + 1);

      await run();

      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('after 1 minute(s); it is still running'));
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('rejects a timeout-minutes that is not a positive integer', async () => {
      when(core.getInput).calledWith('timeout-minutes').mockReturnValue('0');
      await run();

      expect(core.setFailed).toHaveBeenCalledWith('timeout-minutes must be a positive integer');
    });
  });

  describe('host key pinning', () => {
    beforeEach(() => {
      fsWithoutExitFiles();
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
        if (cmd.includes('upterm host')) return readySession();
        if (cmd.includes('session info')) return endedResponse;
        return '';
      });
    });

    it('never passes --skip-host-key-check', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      await run();
      const all = mockedExecShellCommand.mock.calls.map(c => c[0]).join('\n');
      expect(all).not.toContain('--skip-host-key-check');
    });

    it('writes the supplied known_hosts and points upterm at it', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('known-hosts').mockReturnValue('@cert-authority myserver ssh-ed25519 AAAAMINE');
      await run();
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(expect.stringContaining('known_hosts'), '@cert-authority myserver ssh-ed25519 AAAAMINE\n', expect.objectContaining({mode: 0o600}));
    });

    it('uses the bundled key for the default server with no input', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('upterm-server').mockReturnValue(DEFAULT_UPTERM_SERVER);
      when(core.getInput).calledWith('known-hosts').mockReturnValue('');
      await run();
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(expect.stringContaining('known_hosts'), expect.stringContaining('@cert-authority uptermd.upterm.dev '), expect.objectContaining({mode: 0o600}));
    });

    it('fails for a custom server with no known-hosts input', async () => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://relay.example:22');
      when(core.getInput).calledWith('known-hosts').mockReturnValue('');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('known-hosts'));
    });

    it('fails before installing anything, so a missing pin never downloads or runs upterm', async () => {
      // Pins the check to validateInputs(), which runs before
      // installDependencies(): a regression back into launchSession() would
      // still fail the run, but only after a pointless download and version
      // check, silently reordering past this assertion.
      Object.defineProperty(process, 'platform', {value: 'linux'});
      when(core.getInput).calledWith('upterm-server').mockReturnValue('ssh://relay.example:22');
      when(core.getInput).calledWith('known-hosts').mockReturnValue('');
      await run();
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('known-hosts'));
      expect(mockedToolCache.downloadTool).not.toHaveBeenCalled();
      expect(mockedExecShellCommand).not.toHaveBeenCalled();
    });
  });

  describe('teardown', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      fsWithoutExitFiles();
    });

    it('stops the session by name, then removes its directories, and never mints new ones', async () => {
      postState();
      mockedExecShellCommand.mockImplementation(async (cmd: string) => (cmd.includes('session info') ? endedResponse : ''));
      await run();
      const stopIndex = mockedExecShellCommand.mock.calls.findIndex(c => c[0].includes('upterm session stop gha-3f9a1c05'));
      expect(stopIndex).toBeGreaterThanOrEqual(0);
      expect(mockedExecShellCommand.mock.invocationCallOrder[stopIndex]).toBeLessThan(mockFs.rmSync.mock.invocationCallOrder[0]);
      expect(mockFs.mkdtempSync).not.toHaveBeenCalled();
    });

    it('exports the saved XDG directories before stopping, in attached mode too', async () => {
      // Attached mode saves no message; its post step goes straight to teardown,
      // and session stop resolves the session through XDG_STATE_HOME.
      postState({message: ''});
      mockedExecShellCommand.mockImplementation(async () => '');
      delete process.env.XDG_STATE_HOME;
      await run();
      expect(mockedExecShellCommand).toHaveBeenCalledWith(expect.stringContaining('upterm session stop gha-3f9a1c05'), expect.anything());
      expect(process.env.XDG_STATE_HOME).toBeDefined();
    });

    it('on windows, with a drive-letter RUNNER_TEMP, XDG_STATE_HOME is already MSYS-form when session stop is called', async () => {
      // A drive-letter RUNNER_TEMP (e.g. C:\runner\_temp), as a real Windows
      // runner sets it - not the POSIX-style RUNNER_TEMP the rest of this
      // suite uses. Pins two things at once: the win32 conversion
      // (XDG_STATE_HOME must be /c/... for upterm.exe's own child processes,
      // never C:/...) and that exportXdgEnvironment() runs before stopSession()
      // - captured from inside the mock, at the moment the command is built,
      // not after run() resolves, so a regression in either would be caught.
      Object.defineProperty(process, 'platform', {value: 'win32'});
      postState({
        uptermBaseDir: 'C:\\runner\\_temp\\upterm-action-abc',
        uptermRuntimeDir: 'C:\\runner\\_temp\\upterm-rt-abc',
        message: ''
      });
      let capturedXdgStateHome: string | undefined;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('session stop')) capturedXdgStateHome = process.env.XDG_STATE_HOME;
        return '';
      });
      await run();
      expect(capturedXdgStateHome).toBe('/c/runner/_temp/upterm-action-abc/state');
    });

    it('does not stop anything when this run never started a session, but still removes its directories', async () => {
      postState({sessionStarted: '', message: ''});
      await run();
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('session stop'), expect.anything());
      expect(mockFs.rmSync).toHaveBeenCalledWith('/runner/_temp/upterm-action-abc', {recursive: true, force: true});
    });

    it('treats exit 4 from session stop as a quiet no-op, like getSession does for lookups', async () => {
      // A launch that failed part-way (sessionStarted saved, but the record
      // never got written) leaves nothing for `session stop` to find; upterm
      // says so with exit 4. Warning about it every time is noise for an
      // expected case - debug only, same treatment getSession() gives a
      // "not found" lookup.
      postState({message: ''});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('session stop')) throw new ShellCommandError('Command failed with exit code 4: upterm session stop gha-3f9a1c05\nStderr: no session named "gha-3f9a1c05"', 4);
        return '';
      });
      await run();
      expect(core.warning).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.debug).toHaveBeenCalledWith(expect.stringContaining('no session named'));
    });

    it('warns when session stop fails any other way, even with "no session named" in its text', async () => {
      postState({message: ''});
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('session stop')) throw new ShellCommandError('Command failed with exit code 1: upterm session stop gha-3f9a1c05\nStderr: no session named "gha-3f9a1c05"', 1);
        return '';
      });
      await run();
      expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Could not stop upterm session gha-3f9a1c05'));
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('stops the session through bash when the post step is interrupted', async () => {
      postState();
      mockedExecShellCommand.mockImplementation(async (cmd: string) => (cmd.includes('session info') ? readySession() : ''));
      // Park the wait loop at its first sleep, so the signal arrives mid-wait
      // rather than racing a loop that mocked sleeps would spin through.
      mockedSleep.mockImplementation(() => new Promise<void>(() => {}));
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const listeners: Array<() => Promise<void> | void> = [];
      const on = jest.spyOn(process, 'on').mockImplementation(((event: string, fn: () => void) => {
        if (event === 'SIGINT') listeners.push(fn);
        return process;
      }) as never);
      try {
        void run(); // never settles: the loop is parked; not awaited on purpose
        await new Promise(r => setImmediate(r));
        expect(listeners).toHaveLength(1);
        await listeners[0]();
        expect(mockedExecShellCommand).toHaveBeenCalledWith(expect.stringContaining('upterm session stop gha-3f9a1c05'), expect.anything());
        expect(exit).toHaveBeenCalledWith(1);
      } finally {
        on.mockRestore();
        exit.mockRestore();
      }
    });
  });

  describe('join timeout (upterm owns the deadline)', () => {
    const NOW = Date.parse('2026-09-26T10:00:00Z');
    const IN_42S = '2026-09-26T10:00:42Z';
    const SSH_LINE = 'SSH: ssh user@session.upterm.dev';
    const sessionStops = () => mockedExecShellCommand.mock.calls.filter(c => c[0].includes('session stop')).length;
    const commands = () => mockedExecShellCommand.mock.calls.map(c => c[0]);
    const joinLines = () => core.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('A guest joined at'));
    const counting = (fields: Record<string, unknown> = {}) => readySession({joinStateSource: 'daemon', joinTimeout: '1m', joinDeadline: IN_42S, ...fields});
    const endedByTimeout = JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'join_timeout', joinTimeout: '1m', joinDeadline: IN_42S, joinStateSource: 'record'});

    /** Runs run() with console.log captured, and returns the wait's progress lines. */
    async function runCapturingProgress(): Promise<string[]> {
      const lines: string[] = [];
      const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
      return lines.filter(l => l.startsWith('Waiting'));
    }

    /** Post-step shell: `session set` answers setAnswer (or throws it); `session info` walks infoResponses, the last repeating. */
    function postShell(setAnswer: string | Error, ...infoResponses: string[]): {polls: () => number} {
      let polls = 0;
      mockedExecShellCommand.mockImplementation(async (cmd: string) => {
        if (cmd.includes('session set')) {
          if (setAnswer instanceof Error) throw setAnswer;
          return setAnswer;
        }
        if (cmd.includes('session info')) return infoResponses[Math.min(polls++, infoResponses.length - 1)];
        return '';
      });
      return {polls: () => polls};
    }

    let dateNow: jest.SpyInstance;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {value: 'linux'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      fsWithoutExitFiles();
      dateNow = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });

    afterEach(() => dateNow.mockRestore());

    describe('detached post step', () => {
      beforeEach(() => postState());

      it("opens the window with session set before its first poll, and logs upterm's answer", async () => {
        when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('1');
        postShell('session gha-3f9a1c05 ends at 2026-09-26T10:01:00Z unless a guest joins\n', endedResponse);

        await run();

        const set = commands().indexOf('upterm session set gha-3f9a1c05 --join-timeout 1m');
        expect(set).toBeGreaterThanOrEqual(0);
        expect(set).toBeLessThan(commands().findIndex(c => c.includes('session info')));
        expect(core.info).toHaveBeenCalledWith('session gha-3f9a1c05 ends at 2026-09-26T10:01:00Z unless a guest joins');
      });

      it.each(['', '0'])('opens a 10-minute window when wait-timeout-minutes is %p', async input => {
        when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue(input);
        postShell('', endedResponse);

        await run();

        expect(commands()).toContain('upterm session set gha-3f9a1c05 --join-timeout 10m');
      });

      it("logs only upterm's own line when the Windows login shell prints before and after it", async () => {
        postShell('/etc/profile: sourcing /etc/profile.d/msys2.sh\r\nsession gha-3f9a1c05 ends at 2026-09-26T10:10:00Z unless a guest joins\r\nlogout: bye\r\n\r\n', endedResponse);

        await run();

        expect(core.info).toHaveBeenCalledWith('session gha-3f9a1c05 ends at 2026-09-26T10:10:00Z unless a guest joins');
        expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining('/etc/profile'));
        expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining('logout'));
      });

      it("picks upterm's line by this session's name, not by position, for its colon-form answers too", async () => {
        postShell('noise\nsession gha-3f9a1c05: join timeout disabled\nmore noise\n', endedResponse);

        await run();

        expect(core.info).toHaveBeenCalledWith('session gha-3f9a1c05: join timeout disabled');
        expect(core.info).not.toHaveBeenCalledWith('noise');
        expect(core.info).not.toHaveBeenCalledWith('more noise');
      });

      it('skips the wait when upterm has no session by that name (exit 4)', async () => {
        const gone = new ShellCommandError('Command failed with exit code 4: upterm session set gha-3f9a1c05 --join-timeout 10m\nStderr: no session named "gha-3f9a1c05"', 4);
        mockedExecShellCommand.mockImplementation(async (cmd: string) => {
          if (cmd.includes('session set') || cmd.includes('session stop')) throw gone;
          // A regression that ignored armJoinTimeout()'s false would call
          // waitForSession() anyway; answering `session info` with a terminal
          // status here makes that regression fail the assertion below after
          // one poll instead of spinning forever (mocked sleep resolves at
          // once, so an unanswered loop would hang/OOM rather than fail).
          if (cmd.includes('session info')) return endedResponse;
          return '';
        });

        await run();

        expect(sessionInfoCalls()).toBe(0);
        expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
        expect(core.warning).not.toHaveBeenCalled();
        expect(mockFs.rmSync).toHaveBeenCalledWith('/runner/_temp/upterm-action-abc', {recursive: true, force: true});
      });

      it('warns when upterm could not confirm the window, then waits anyway without retrying', async () => {
        const unconfirmed = new ShellCommandError('Command failed with exit code 1: upterm session set gha-3f9a1c05 --join-timeout 10m\nStderr: could not confirm the change to session gha-3f9a1c05', 1);
        const shell = postShell(unconfirmed, counting(), counting(), endedByTimeout);

        await run();

        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('could not confirm the change to session gha-3f9a1c05'));
        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("job's timeout-minutes"));
        expect(shell.polls()).toBe(3);
        expect(commands().filter(c => c.includes('session set'))).toHaveLength(1);
      });

      it('ends at once, without a warning, when the session already ended during the build', async () => {
        postShell('session gha-3f9a1c05 has already ended (exited)\n', JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'exited', exitCode: 0}));

        await run();

        expect(sessionInfoCalls()).toBe(1);
        expect(core.info).toHaveBeenCalledWith('session gha-3f9a1c05 has already ended (exited)');
        expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
        expect(core.warning).not.toHaveBeenCalled();
      });
    });

    describe('launch', () => {
      const launch = () => commands().find(c => c.includes('upterm host')) as string;

      beforeEach(() => baselineShell(readySession(), endedResponse));

      it.each([
        ['5', " --server 'ssh://myserver:22' --join-timeout 5m"],
        ['', " --server 'ssh://myserver:22'"],
        ['0', " --server 'ssh://myserver:22'"]
      ])('attached: wait-timeout-minutes %p ends the launch line with %p', async (input, tail) => {
        when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue(input);

        await run();

        expect(launch().endsWith(tail)).toBe(true);
        expect(commands().some(c => c.includes('session set'))).toBe(false);
      });

      it('never passes --join-timeout in detached mode, whose window opens after the build', async () => {
        // A window counted from launch would end the session mid-build.
        when(core.getInput).calledWith('detached').mockReturnValue('true');
        when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('1');

        await run();

        expect(launch()).not.toContain('--join-timeout');
      });
    });

    describe('the wait', () => {
      // upterm v0.38.0+ says ending as soon as teardown begins, and records why
      // only in its final write: what e2e saw at the deadline.
      const endingUnrecorded = JSON.stringify({name: 'gha-3f9a1c05', status: 'ending', reason: 'unknown', joinTimeout: '1m', joinDeadline: IN_42S, joinStateSource: 'record'});

      it("waits for upterm's final write when it says ending before recording why, and reports the join timeout", async () => {
        baselineShell(counting(), counting(), endingUnrecorded, endingUnrecorded, endedByTimeout);

        const lines = await runCapturingProgress();

        expect(core.warning).toHaveBeenCalledWith('Timed out waiting for client to connect (join timeout 1m)');
        expect(core.info).not.toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
        expect(core.info).toHaveBeenCalledWith('Session gha-3f9a1c05 (ending)');
        // An ending session is waiting for nobody: no countdown or connect lines for it.
        expect(lines).toEqual([`Waiting for client to connect (at most 42 more second(s))\nSSH: ssh user@session123.upterm.dev`]);
      });

      it('reports as soon as an ending answer carries its reason, without waiting for ended', async () => {
        baselineShell(counting(), counting(), endingUnrecorded, JSON.stringify({name: 'gha-3f9a1c05', status: 'ending', reason: 'exited', exitCode: 3}), endedResponse);

        await run();

        expect(core.info).toHaveBeenCalledWith('Exit code: 3');
        expect(sessionInfoCalls()).toBe(3);
      });

      it('gives a session stuck ending six more polls, then reports what it has', async () => {
        baselineShell(counting(), counting(), endingUnrecorded);

        await run();

        expect(core.info).toHaveBeenCalledWith("Exiting debugging session: 'upterm' quit");
        // One countdown poll, then the first ending answer and six more.
        expect(sessionInfoCalls()).toBe(8);
      });

      it("shows upterm join above the ssh line on each wait line, as upterm's own view does", async () => {
        baselineShell(counting({joinCommand: JOIN_COMMAND}), counting({joinCommand: JOIN_COMMAND}), endedByTimeout);

        const lines = await runCapturingProgress();

        expect(lines).toEqual([`Waiting for client to connect (at most 42 more second(s))\nJoin: ${JOIN_COMMAND}\nSSH: ssh user@session123.upterm.dev`]);
      });

      it('never stops the session itself, however long past the deadline; upterm ends it', async () => {
        when(core.getInput).calledWith('wait-timeout-minutes').mockReturnValue('1');
        let polls = 0;
        mockedExecShellCommand.mockImplementation(async (cmd: string) => {
          if (cmd.includes('upterm version')) return 'Upterm version 0.32.0\n';
          if (cmd.includes('upterm host')) return counting();
          if (!cmd.includes('session info')) return '';
          polls++;
          return polls < 200 ? counting({joinDeadline: '2026-09-26T09:50:00Z'}) : endedByTimeout;
        });

        await run();

        expect(polls).toBe(200);
        expect(sessionStops()).toBe(0);
        expect(core.warning).toHaveBeenCalledWith('Timed out waiting for client to connect (join timeout 1m)');
        expect(core.info).toHaveBeenCalledWith('Upterm session timed out - no client connected within the specified wait-timeout-minutes');
      });

      it('keeps waiting while upterm redials, says why each poll, and reports the end once', async () => {
        const reconnecting = readySession({
          status: 'reconnecting',
          reconnect: 'supported',
          tunnelLostAt: '2026-09-26T09:59:50Z',
          tunnelReason: 'relay_error',
          tunnelError: 'error creating session: could not initialize session: failed to create session: consul down',
          nextAttemptAt: '2026-09-26T10:00:05Z'
        });
        let polls = 0;
        mockedExecShellCommand.mockImplementation(async (cmd: string) => {
          if (cmd.includes('upterm version')) return 'Upterm version 0.35.0\n';
          if (cmd.includes('upterm host')) return readySession();
          if (!cmd.includes('session info')) return '';
          return polls++ < 5 ? reconnecting : endedResponse;
        });

        const lines = await runCapturingProgress();

        const infoLines = core.info.mock.calls.map(c => String(c[0]));
        expect(polls).toBe(6);
        // The progress line is the one a ready session gets: the outage changes only the Session line.
        expect(lines).toEqual(Array(5).fill(`Waiting for session to end (join timeout unconfirmed: upterm answered from its record)\nSSH: ${READY_SESSION.sshCommand}`));
        expect(infoLines.filter(l => l === 'Session gha-3f9a1c05 (reconnecting: relay_error)')).toHaveLength(5);
        expect(infoLines.filter(l => l === "Exiting debugging session: 'upterm' quit")).toHaveLength(1);
        expect(sessionStops()).toBe(0);
      });

      it("logs upterm's error once per change of reason or error, and again for a new outage after the tunnel is back", async () => {
        const down = (tunnelReason: string, tunnelError: string) => readySession({status: 'reconnecting', tunnelLostAt: '2026-09-26T09:59:50Z', tunnelReason, tunnelError});
        const reset = 'read tcp 10.1.0.4:41522->66.241.124.67:22: read: connection reset by peer';
        const dns = 'dial tcp: lookup uptermd.upterm.dev: no such host';
        const consul = 'error creating session: could not initialize session: failed to create session: consul down';
        postState();
        postShell('', readySession(), down('network', reset), down('network', reset), down('network', dns), down('relay_error', consul), down('relay_error', consul), readySession(), down('relay_error', consul), endedResponse);

        await runCapturingProgress();

        const lines = core.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('Session ') || l.startsWith("Upterm's tunnel"));
        expect(lines).toEqual([
          'Session gha-3f9a1c05 (ready)',
          `Upterm's tunnel is down (network): ${reset}`,
          'Session gha-3f9a1c05 (reconnecting: network)',
          'Session gha-3f9a1c05 (reconnecting: network)',
          `Upterm's tunnel is down (network): ${dns}`,
          'Session gha-3f9a1c05 (reconnecting: network)',
          `Upterm's tunnel is down (relay_error): ${consul}`,
          'Session gha-3f9a1c05 (reconnecting: relay_error)',
          'Session gha-3f9a1c05 (reconnecting: relay_error)',
          'Session gha-3f9a1c05 (ready)',
          `Upterm's tunnel is down (relay_error): ${consul}`,
          'Session gha-3f9a1c05 (reconnecting: relay_error)'
        ]);
        // Each outage line is a log line, not an annotation.
        expect(core.warning).not.toHaveBeenCalled();
      });

      it("adds upterm's error to the disconnected warning", async () => {
        postState();
        postShell('', readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'disconnected', tunnelReason: 'reconnect_unsupported', tunnelError: 'EOF'}));

        await run();

        expect(core.warning).toHaveBeenCalledWith('upterm lost its connection to the server; this session can no longer be reached (EOF)');
      });

      it('logs a new outage whose recovery fell between two polls', async () => {
        const down = (tunnelLostAt: string) => readySession({status: 'reconnecting', tunnelLostAt, tunnelReason: 'network', tunnelError: 'EOF'});
        postState();
        postShell('', down('2026-09-26T09:59:50Z'), down('2026-09-26T09:59:50Z'), down('2026-09-26T09:59:58Z'), endedResponse);

        await runCapturingProgress();

        const lines = core.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("Upterm's tunnel"));
        expect(lines).toEqual(["Upterm's tunnel is down (network): EOF", "Upterm's tunnel is down (network): EOF"]);
      });

      it('keeps the disconnected warning as it was when upterm gives no error', async () => {
        postState();
        postShell('', readySession(), JSON.stringify({name: 'gha-3f9a1c05', status: 'disconnected'}));

        await run();

        expect(core.warning).toHaveBeenCalledWith('upterm lost its connection to the server; this session can no longer be reached');
      });

      it('reports a join timeout without a duration when the record has none', async () => {
        postState();
        postShell('', JSON.stringify({name: 'gha-3f9a1c05', status: 'ended', reason: 'join_timeout'}));

        await run();

        expect(core.warning).toHaveBeenCalledWith('Timed out waiting for client to connect');
      });

      it("shows the seconds left before upterm's deadline, and 0 once it has passed", async () => {
        postState();
        postShell('', counting(), counting({joinDeadline: '2026-09-26T09:59:59Z'}), endedByTimeout);

        const lines = await runCapturingProgress();

        expect(lines).toEqual([`Waiting for client to connect (at most 42 more second(s))\n${SSH_LINE}`, `Waiting for client to connect (at most 0 more second(s))\n${SSH_LINE}`]);
      });

      it('announces the first join once, and a later stale response cannot bring the countdown back', async () => {
        postState();
        const joined = readySession({joinStateSource: 'daemon', firstGuestJoinedAt: '2026-09-26T09:58:00Z'});
        // A record written before the join, served while the daemon did not answer.
        const stale = counting({joinStateSource: 'record'});
        postShell('session gha-3f9a1c05: a guest joined at 2026-09-26T09:58:00Z; automatic join timeout disabled\n', joined, joined, stale, stale, endedResponse);

        const lines = await runCapturingProgress();

        expect(joinLines()).toEqual(['A guest joined at 2026-09-26T09:58:00Z; automatic join timeout disabled']);
        expect(lines).toEqual(Array(4).fill(`Waiting for session to end\n${SSH_LINE}`));
      });

      it('announces a join upterm read from its record: a recorded join is never stale', async () => {
        postState();
        postShell('', readySession({joinStateSource: 'record', firstGuestJoinedAt: '2026-09-26T09:58:00Z'}), endedResponse);

        const lines = await runCapturingProgress();

        expect(joinLines()).toEqual(['A guest joined at 2026-09-26T09:58:00Z; automatic join timeout disabled']);
        expect(lines).toEqual([`Waiting for session to end\n${SSH_LINE}`]);
      });

      it('labels join state that upterm read from its record, or did not attribute, as unconfirmed', async () => {
        postState();
        // readySession() carries no joinStateSource at all.
        postShell('', counting({joinStateSource: 'record'}), readySession(), endedResponse);

        const lines = await runCapturingProgress();

        expect(lines).toEqual([
          `Waiting for client to connect (at most 42 more second(s), unconfirmed: upterm answered from its record)\n${SSH_LINE}`,
          `Waiting for session to end (join timeout unconfirmed: upterm answered from its record)\n${SSH_LINE}`
        ]);
      });

      it('never treats guestCount as a join', async () => {
        // guestCount counts forwarding-only presence, and is a current count, not an event.
        postState();
        postShell('', counting({guestCount: 1}), endedResponse);

        const lines = await runCapturingProgress();

        expect(joinLines()).toEqual([]);
        expect(lines).toEqual([`Waiting for client to connect (at most 42 more second(s))\n${SSH_LINE}`]);
      });
    });
  });

  describe('private per-run directories', () => {
    afterEach(() => {
      // Some tests below point RUNNER_TEMP elsewhere; the rest of the file
      // assumes the module-level value.
      process.env.RUNNER_TEMP = RUNNER_TEMP;
    });

    it('creates private per-run directories rooted at RUNNER_TEMP', async () => {
      await run();

      expect(mockFs.mkdtempSync).toHaveBeenCalledWith(path.join('/runner/_temp', 'upterm-action-'));
      expect(mockFs.mkdtempSync).toHaveBeenCalledWith(path.join('/runner/_temp', 'upterm-rt-'));
      expect(mockFs.chmodSync).toHaveBeenCalledWith(expect.stringContaining('upterm-rt-'), 0o700);
      // RUNNER_TEMP fit, so nothing fell back and there is nothing to explain.
      expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining("for upterm's runtime directory"));
    });

    it('keeps the runtime directory under a self-hosted RUNNER_TEMP that fits the socket budget', async () => {
      // GitHub's default self-hosted layout. With the old `upterm-runtime-`
      // prefix the socket path here was 105 bytes and upterm refused it; the
      // shorter prefix brings it to 100, inside the 103-byte limit.
      const selfHosted = '/home/azureuser/actions-runner/_work/_temp';
      process.env.RUNNER_TEMP = selfHosted;

      await run();

      expect(mockFs.mkdtempSync).toHaveBeenCalledWith(path.join(selfHosted, 'upterm-rt-'));
      expect(core.saveState).toHaveBeenCalledWith('uptermRuntimeDir', path.join(selfHosted, 'upterm-rt-') + 'abc123');
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('falls back to os.tmpdir() for the runtime directory when RUNNER_TEMP is too long for upterm', async () => {
      // 47 bytes: the socket path under it would be 105, over upterm's 103, and
      // `upterm host --name` would exit before creating any session.
      const longRunnerTemp = '/Users/administrator/actions-runner/_work/_temp';
      process.env.RUNNER_TEMP = longRunnerTemp;

      await run();

      // Runtime under os.tmpdir() (mocked to /mock-tmp); the base dir holds no
      // sockets, so it stays under RUNNER_TEMP.
      expect(mockFs.mkdtempSync).toHaveBeenCalledWith(path.join('/mock-tmp', 'upterm-rt-'));
      expect(mockFs.mkdtempSync).toHaveBeenCalledWith(path.join(longRunnerTemp, 'upterm-action-'));
      expect(mockFs.mkdtempSync).not.toHaveBeenCalledWith(path.join(longRunnerTemp, 'upterm-rt-'));
      // The post step restores and removes whatever was saved, wherever it is.
      expect(core.saveState).toHaveBeenCalledWith('uptermRuntimeDir', path.join('/mock-tmp', 'upterm-rt-') + 'abc123');
      expect(process.env.XDG_RUNTIME_DIR).toBe((path.join('/mock-tmp', 'upterm-rt-') + 'abc123').replace(/\\/g, '/'));
      // A self-hosted user can see where the sockets went, and why.
      const fallbackInfo = core.info.mock.calls.map(c => String(c[0])).filter(m => m.includes("for upterm's runtime directory"));
      expect(fallbackInfo).toHaveLength(1);
      expect(fallbackInfo[0]).toContain('/mock-tmp');
      expect(fallbackInfo[0]).toContain('105 bytes');
      expect(fallbackInfo[0]).toContain('103-byte');
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('fails with an actionable message, before launching upterm, when no candidate fits the socket budget', async () => {
      // Windows has no /tmp fallback, so a long RUNNER_TEMP and a long TEMP
      // leave nowhere to put the sockets.
      Object.defineProperty(process, 'platform', {value: 'win32'});
      Object.defineProperty(process, 'arch', {value: 'x64'});
      process.env.RUNNER_TEMP = 'C:/Users/administrator/actions-runner/_work/_temp';
      // Re-acquired after loadAction(): resetModules() recreated the os mock.
      const os = require('os');
      (os.tmpdir as jest.Mock).mockReturnValue('C:/Users/a-very-long-user-name/AppData/Local/Temp');

      await run();

      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('103-byte limit'));
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('TMP/TEMP'));
      // Names each measured path and its length.
      expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('107 bytes'));
      expect(mockedExecShellCommand).not.toHaveBeenCalledWith(expect.stringContaining('upterm host --detach'), expect.anything());
      expect(core.saveState).not.toHaveBeenCalledWith('sessionStarted', 'true');
      expect(mockFs.mkdtempSync).not.toHaveBeenCalledWith(expect.stringContaining('upterm-rt-'));
    });

    it('exports XDG_STATE_HOME so session lookups find the record', async () => {
      await run();

      // session info resolves the record through XDG_STATE_HOME; if the action's
      // own shell disagrees with the host, a live session reports as missing.
      // Assert the EXACT values: state and config both live under the base dir,
      // so a substring match on 'upterm-action-' cannot tell them apart - and
      // would not notice the two being swapped, or config never being set.
      //
      // exportXdgEnvironment() always converts through toShellPath/toMsys2Path
      // before assigning these - Shape B, forward slashes only - unlike the raw
      // UPTERM_DATA_DIR/UPTERM_RUNTIME_DIR constants, which are Shape A.
      expect(process.env.XDG_STATE_HOME).toBe(path.join(UPTERM_DATA_DIR, 'state').replace(/\\/g, '/'));
      expect(process.env.XDG_CONFIG_HOME).toBe(path.join(UPTERM_DATA_DIR, 'config').replace(/\\/g, '/'));
      expect(process.env.XDG_RUNTIME_DIR).toBe(UPTERM_RUNTIME_DIR.replace(/\\/g, '/'));
    });

    it('saves the directories for the post process', async () => {
      await run();

      expect(core.saveState).toHaveBeenCalledWith('uptermBaseDir', UPTERM_DATA_DIR);
      expect(core.saveState).toHaveBeenCalledWith('uptermRuntimeDir', UPTERM_RUNTIME_DIR);
    });
  });
});
