import os from 'os';
import fs from 'fs';
import path from 'path';
import * as core from '@actions/core';
import * as github from '@actions/github';
import * as tc from '@actions/tool-cache';
import {execShellCommand, shellEscape, sleep} from './helpers';
import {
  connectLines,
  generateSessionName,
  getSession,
  hasGuestJoined,
  isNoSuchSession,
  isTerminal,
  isUptermVersionSupported,
  outcomePending,
  parseUptermVersion,
  parseSessionInfo,
  SessionInfo,
  formatVersion,
  UPTERM_MIN_VERSION,
  statusLabel,
  tunnelDownLine,
  waitStatusLine
} from './session';
import {knownHostsFor} from './knownHosts';
import {AuthorizedKey, parseAuthorizedKeys} from './authorizedKeys';
import {SshCommandStatus} from './commitStatus';

// Constants
const UPTERM_DEFAULT_REPOSITORY = 'owenthereal/upterm';
// OWNER/NAME as GitHub spells them: what upterm-repository must look like
// before it goes into a download URL.
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SESSION_STATUS_POLL_INTERVAL = 5000;
// Consecutive failed lookups between warnings, ~1 minute at the 5s poll
// interval. The first failure always warns.
const UNKNOWN_POLL_WARN_INTERVAL = 12;
// Further polls for upterm's final write once it says ending without a reason,
// ~30s at the 5s poll interval; then the wait reports what it has.
const ENDING_OUTCOME_POLLS = 6;
const SUPPORTED_UPTERM_ARCHITECTURES = ['amd64', 'arm64'] as const;
// idle-timeout-minutes' default in action.yml; also what an empty value means.
const DEFAULT_IDLE_TIMEOUT_MINUTES = 15;
// end-by: an RFC 3339 time with a date, a time and an offset. Date.parse alone
// accepts far more (dates without times, local times), and a local time would
// mean whatever the runner's time zone says.
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

// Continue file paths - users can touch either location to exit the session
// /continue may require sudo, but $GITHUB_WORKSPACE/continue never does
const CONTINUE_FILE_PATHS = {
  win32: 'C:/msys64/continue',
  unix: '/continue'
} as const;

// Deterministic directories for all upterm-related files in CI environments.
// We explicitly set these to ensure upterm and our action create files in
// predictable, writable locations across all platforms. This avoids issues
// where platform defaults (e.g., /run/user/<uid> on Linux) don't exist or
// aren't writable in CI environments like GitHub Actions.

interface UptermDirs {
  base: string;
  runtime: string;
  state: string;
  config: string;
}

// Cache for getUptermDirs() to avoid repeated path computation
let uptermDirsCache: UptermDirs | null = null;

// upterm refuses any socket path longer than this many bytes, on every platform
// (host/sessiondir/sessiondir.go:87, `maxSocketPath = 103`). The path it
// measures is $XDG_RUNTIME_DIR/upterm/sessions/<name>/attach.sock
// (utils/utils.go:43,84-86 append `upterm`; sessiondir.go:154-160
// CheckSocketPath), and it measures it while validating `upterm host --name`
// (cmd/upterm/command/host.go:320-331) - so an over-long root makes
// `upterm host` exit immediately, before any session record exists.
const UPTERM_MAX_SOCKET_PATH = 103;
// Kept short on purpose: every byte here comes out of the socket budget above.
const RUNTIME_DIR_PREFIX = 'upterm-rt-';
// fs.mkdtempSync appends exactly six characters to its prefix.
const MKDTEMP_SUFFIX_PLACEHOLDER = 'XXXXXX';

/**
 * Root for this run's base directory (state, config, timeout flag).
 *
 * The base directory holds no sockets, so its length does not matter.
 * RUNNER_TEMP is reaped by the runner per job.
 */
function tempRoot(): string {
  return process.env.RUNNER_TEMP || os.tmpdir();
}

/** The attach socket path upterm will measure if the runtime dir is created under `root`. */
function runtimeSocketPath(root: string, sessionName: string): string {
  return path.join(root, `${RUNTIME_DIR_PREFIX}${MKDTEMP_SUFFIX_PLACEHOLDER}`, 'upterm', 'sessions', sessionName, 'attach.sock');
}

/**
 * Root for this run's runtime directory (XDG_RUNTIME_DIR, which holds upterm's
 * sockets): the first candidate whose socket path fits upterm's budget.
 *
 * This deliberately departs from the design spec, which said no action-side
 * length check was needed because upterm's own check reports it better. That
 * reasoning assumed the user picks the root. The action does: it overrides
 * XDG_RUNTIME_DIR, so a runner whose RUNNER_TEMP is too long - GitHub's default
 * self-hosted layout, ~/actions-runner/_work/_temp, under a long user name -
 * could never start a session, and the user could not fix it.
 *
 * /tmp is the last resort, non-Windows only. It is reached only when both
 * preferred roots are too long. Unlike RUNNER_TEMP it is not reaped by the
 * runner, so the directory is removed only if the post step runs - a cancelled
 * job leaves it behind. If /tmp is unwritable, mkdtempSync fails with a clear
 * error.
 */
function runtimeRoot(sessionName: string): string {
  const runnerTemp = process.env.RUNNER_TEMP;
  const candidates = [...new Set([runnerTemp, os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])].filter((c): c is string => !!c))];
  const tooLong: string[] = [];

  for (const candidate of candidates) {
    const socketPath = runtimeSocketPath(candidate, sessionName);
    // Bytes, not characters: upterm compares len() of a Go string.
    const bytes = Buffer.byteLength(socketPath);
    if (bytes > UPTERM_MAX_SOCKET_PATH) {
      tooLong.push(`${socketPath} is ${bytes} bytes`);
      continue;
    }
    if (candidate !== runnerTemp) {
      const why = tooLong.length ? `${tooLong.join('; ')}, over upterm's ${UPTERM_MAX_SOCKET_PATH}-byte socket path limit` : 'RUNNER_TEMP is not set';
      core.info(`Using ${candidate} for upterm's runtime directory: ${why}`);
    }
    return candidate;
  }

  throw new Error(
    `Cannot create upterm's runtime directory: every candidate gives a socket path over upterm's ${UPTERM_MAX_SOCKET_PATH}-byte limit (${tooLong.join('; ')}). ` +
      'Use a shorter runner work folder (it contains RUNNER_TEMP), or on Windows point TMP/TEMP at a shorter directory.'
  );
}

function createPrivateDir(root: string, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(root, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function getUptermDirs(): UptermDirs {
  if (uptermDirsCache) {
    return uptermDirsCache;
  }

  // The post process is a separate Node process: it restores what main saved
  // rather than minting fresh directories that would point nowhere.
  const savedBase = core.getState('uptermBaseDir');
  const savedRuntime = core.getState('uptermRuntimeDir');

  // Each directory is saved as soon as it exists: runtimeRoot() can throw, and
  // the post step can only remove a base directory it was told about.
  const base = savedBase || createPrivateDir(tempRoot(), 'upterm-action-');
  if (!savedBase) core.saveState('uptermBaseDir', base);
  // getSessionName() is memoized, so the name measured here is the one passed
  // to `upterm host --name`.
  const runtime = savedRuntime || createPrivateDir(runtimeRoot(getSessionName()), RUNTIME_DIR_PREFIX);
  if (!savedRuntime) core.saveState('uptermRuntimeDir', runtime);

  const state = path.join(base, 'state');
  uptermDirsCache = {
    base,
    runtime, // XDG_RUNTIME_DIR - for sockets
    state, // XDG_STATE_HOME - for upterm's session records and logs
    config: path.join(base, 'config') // XDG_CONFIG_HOME
  };
  return uptermDirsCache;
}

// Cache for getSessionName(); the name must be identical for every call within
// a process, and identical across main and post.
let sessionNameCache: string | null = null;

/**
 * This run's session name.
 *
 * Minted once in main and saved as state, so the post process - a separate Node
 * process - addresses the same session rather than inventing a new name that
 * matches nothing.
 */
function getSessionName(): string {
  if (sessionNameCache) return sessionNameCache;
  const saved = core.getState('sessionName');
  sessionNameCache = saved || generateSessionName();
  if (!saved) core.saveState('sessionName', sessionNameCache);
  return sessionNameCache;
}

/** The XDG values in the form upterm and the shell expect them. */
interface XdgPaths {
  runtime: string;
  state: string;
  config: string;
}

/**
 * Export XDG_* to this process so the action's own `upterm session info` calls
 * resolve the same session record the host published to, and return the
 * converted values for anyone who needs to write them somewhere else.
 *
 * upterm finds a session's record through XDG_STATE_HOME
 * (cmd/upterm/command/session.go:425). execShellCommand inherits process.env
 * on both platforms (see its spawn call), so one assignment covers every call
 * site, in main and in post alike.
 *
 * The conversion lives here and only here. XDG_STATE_HOME must agree exactly
 * between the host process (which publishes the record) and every query (which
 * resolves it); a second copy of `win32 ? toMsys2Path : toShellPath` elsewhere
 * would agree only by coincidence, and diverge silently - on one platform only
 * - the first time either copy is edited.
 */
function exportXdgEnvironment(): XdgPaths {
  const dirs = getUptermDirs();
  // On Windows this is POSIX-style (/c/Users/... not C:/Users/...) not because
  // upterm.exe itself expects that - it's a native executable - but because
  // MSYS2's bash converts POSIX-style env values to Windows form automatically
  // when it launches a native child process. Every upterm call goes through
  // bash for exactly that reason.
  const convert = process.platform === 'win32' ? toMsys2Path : toShellPath;
  const xdg: XdgPaths = {
    runtime: convert(dirs.runtime),
    state: convert(dirs.state),
    config: convert(dirs.config)
  };

  process.env.XDG_RUNTIME_DIR = xdg.runtime;
  process.env.XDG_STATE_HOME = xdg.state;
  process.env.XDG_CONFIG_HOME = xdg.config;

  return xdg;
}

// Utility Functions

/**
 * Convert path to forward slashes for shell use.
 * Keeps Windows drive letter format (C:/) for native Windows executables.
 *
 * Use this for:
 * - Paths passed to native Windows executables (upterm.exe)
 * - Paths used in MSYS2 bash commands (works with both formats)
 * - SSH key generation paths
 * - Tmux config paths when invoked from bash
 *
 * @example
 * // On Windows:
 * toShellPath('C:\\Users\\foo\\bar') // => 'C:/Users/foo/bar'
 * // On Unix:
 * toShellPath('/home/foo/bar')       // => '/home/foo/bar'
 *
 * @param filePath - The file path to convert
 * @returns Path with forward slashes, preserving Windows drive format
 */
function toShellPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

/**
 * Convert Windows path to MSYS2/Cygwin POSIX-style path.
 * Transforms C:/Users/... into /c/Users/...
 *
 * Use this for:
 * - XDG environment variables (XDG_RUNTIME_DIR, XDG_STATE_HOME, etc.)
 * - A path handed to a bash command that will itself launch a native Windows
 *   child process (e.g. the `cp` source path when copying upterm.exe into
 *   MSYS2's /usr/bin) - MSYS2's bash converts it to Windows form
 *   automatically for that child, so the value bash itself sees must be
 *   POSIX-style
 *
 * @example
 * // On Windows:
 * toMsys2Path('C:\\Users\\foo\\bar') // => '/c/Users/foo/bar'
 * toMsys2Path('C:/Users/foo/bar')    // => '/c/Users/foo/bar'
 * // On Unix (no transformation):
 * toMsys2Path('/home/foo/bar')       // => '/home/foo/bar'
 *
 * @param filePath - The file path to convert
 * @returns POSIX-style path on Windows, unchanged on Unix
 */
function toMsys2Path(filePath: string): string {
  let result = filePath.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    result = result.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  }
  return result;
}

type UptermArchitecture = (typeof SUPPORTED_UPTERM_ARCHITECTURES)[number];

export function getUptermArchitecture(nodeArch: string): UptermArchitecture | null {
  switch (nodeArch) {
    case 'x64':
      return 'amd64';
    case 'arm64':
      return 'arm64';
    default:
      return null;
  }
}

function validateArchitecture(arch: string): UptermArchitecture {
  const uptermArch = getUptermArchitecture(arch);
  if (!uptermArch) {
    throw new Error(`Unsupported architecture for upterm: ${arch}. Only x64 and arm64 are supported.`);
  }
  return uptermArch;
}

export function getUptermDownloadUrl(platform: 'linux' | 'darwin' | 'win32', nodeArch: string): string {
  const uptermArch = validateArchitecture(nodeArch);
  const artifactPlatformMap: Record<string, string> = {
    darwin: 'darwin',
    linux: 'linux',
    win32: 'windows'
  };
  const artifactPlatform = artifactPlatformMap[platform];
  const filename = `upterm_${artifactPlatform}_${uptermArch}.tar.gz`;

  const versionInput = core.getInput('upterm-version');
  const version = versionInput?.trim();
  const versionSegment = version ? `download/${version}` : 'latest/download';
  const url = `https://github.com/${uptermRepository()}/releases/${versionSegment}/${filename}`;

  core.debug(`Upterm download URL resolved to ${url}`);
  return url;
}

/**
 * The GitHub repository upterm's release is downloaded from: upterm-repository,
 * for a fork's build, or owenthereal/upterm. validateInputs() has already
 * refused one that isn't OWNER/NAME.
 */
function uptermRepository(): string {
  return core.getInput('upterm-repository').trim() || UPTERM_DEFAULT_REPOSITORY;
}

function validateInputs(): void {
  if (!GITHUB_REPOSITORY_PATTERN.test(uptermRepository())) {
    throw new Error(`upterm-repository must be a GitHub repository as OWNER/NAME, e.g. ${UPTERM_DEFAULT_REPOSITORY}`);
  }

  // upterm refuses --allow-exec on Windows; said here, before anything is
  // downloaded, rather than by a launch that fails.
  if (core.getInput('allow-exec') === 'true' && process.platform === 'win32') {
    throw new Error('allow-exec is not supported on Windows runners');
  }

  const waitTimeout = core.getInput('wait-timeout-minutes');
  if (waitTimeout) {
    const parsedTimeout = parseInt(waitTimeout, 10);
    if (isNaN(parsedTimeout) || parsedTimeout < 0 || parsedTimeout > 1440 || !Number.isInteger(parsedTimeout)) {
      throw new Error('wait-timeout-minutes must be a valid positive integer not exceeding 1440 (24 hours)');
    }
  }

  const uptermServer = core.getInput('upterm-server');
  if (!uptermServer) {
    throw new Error('upterm-server is required');
  }

  // Before installDependencies() downloads anything: a missing pin is a
  // configuration error, and the README promises it surfaces at startup.
  const knownHosts = knownHostsFor(uptermServer, core.getInput('known-hosts'));
  if (knownHosts instanceof Error) throw knownHosts;

  sessionLimitsInput();
  authorizedKeysInput();
}

/** The authorized-keys input's keys; throws for one that isn't a public key line. */
function authorizedKeysInput(): AuthorizedKey[] {
  const keys = parseAuthorizedKeys(core.getInput('authorized-keys') ?? '');
  if (keys instanceof Error) throw keys;
  return keys;
}

/** The session limits this run asks upterm for. */
export interface SessionLimits {
  /** idle-timeout-minutes; 0 for none. */
  idleMinutes: number;
  /** Whether idle-timeout-minutes was set to something other than its default. */
  idleExplicit: boolean;
  /** end-by as UTC RFC 3339, or '' for none. */
  endBy: string;
}

/**
 * idle-timeout-minutes and end-by, checked. Throws for a value that isn't one,
 * and for an end-by already past: upterm would refuse it at the launch, after
 * the download.
 */
function sessionLimitsInput(now = Date.now()): SessionLimits {
  const rawIdle = core.getInput('idle-timeout-minutes').trim();
  const idleMinutes = rawIdle === '' ? DEFAULT_IDLE_TIMEOUT_MINUTES : Number(rawIdle);
  if (!/^\d*$/.test(rawIdle) || !Number.isInteger(idleMinutes) || idleMinutes > 1440) {
    throw new Error('idle-timeout-minutes must be a whole number of minutes from 0 (no idle timeout) to 1440');
  }

  const rawEndBy = core.getInput('end-by').trim();
  let endBy = '';
  if (rawEndBy) {
    const at = Date.parse(rawEndBy);
    if (!RFC3339_PATTERN.test(rawEndBy) || isNaN(at)) {
      throw new Error(`end-by must be an RFC 3339 time such as 2026-12-04T18:30:00Z, got "${rawEndBy}"`);
    }
    if (at <= now) {
      throw new Error(`end-by ${rawEndBy} has already passed: no session started`);
    }
    endBy = new Date(at).toISOString().replace(/\.000Z$/, 'Z');
  }

  return {idleMinutes, idleExplicit: idleMinutes !== DEFAULT_IDLE_TIMEOUT_MINUTES, endBy};
}

export async function run() {
  // ssh-command-status, once its first status is posted; told of a launch
  // that fails after that.
  let sshStatus: SshCommandStatus | null = null;
  let sshStatusReady = false;
  try {
    // wait/action.yml runs this same bundle, as a separate action with no post.
    if (core.getInput('wait-for-session') === 'true') {
      await runWaitStep();
      return;
    }

    // Check if this is the POST action
    if (core.getState('isPost') === 'true') {
      await runPost();
      return;
    }

    // Mark that the main action has run (for POST action detection)
    // This must happen before any fallible setup - input validation included -
    // so the post action always runs cleanup instead of re-entering the main
    // path and reporting the same failure twice.
    core.saveState('isPost', 'true');

    validateInputs();

    // Not a failure: this step usually runs under if: failure(), where a Dependabot
    // run's only actor is a bot. And never a launch: with no --authorized-user
    // and no key, upterm would let in anyone holding the connect string.
    const allowedUsers = getAllowedUsers();
    const extraKeys = authorizedKeysInput();
    if (core.getInput('limit-access-to-actor') === 'true' && allowedUsers.length === 0 && extraKeys.length === 0) {
      core.warning(
        'No upterm session started: limit-access-to-actor left no one to authorize, because bot accounts have no SSH keys. Re-run the job to be authorized yourself, list users in limit-access-to-users, or give keys in authorized-keys.'
      );
      return;
    }
    for (const key of extraKeys) core.info(`Authorizing a key from authorized-keys: ${key.fingerprint}${key.comment ? ` (${key.comment})` : ''}`);

    // Before anything is downloaded: posting the first status is the
    // opt-in's permission check, and it fails the step.
    const status = SshCommandStatus.forMain();
    await status?.starting();
    sshStatus = status;

    await installDependencies();
    await assertSupportedUptermVersion();
    const requested = sessionLimitsInput();
    const help = core.getInput('allow-exec') === 'true' || requested.idleMinutes > 0 || requested.endBy ? await uptermHostHelp() : '';
    assertAllowExecSupported(help);
    const limits = supportedSessionLimits(requested, help);
    const continueFilesAtLaunch = snapshotContinueFiles();
    const session = await startUptermSession(allowedUsers, extraKeys, limits);
    await sshStatus?.ready(session.sshCommand ?? '');
    sshStatusReady = true;

    if (core.getInput('detached') === 'true') {
      await runDetachedMode(session, continueFilesAtLaunch, limits);
      return;
    }

    await waitForSession(connectLines(session), continueFilesAtLaunch);
  } catch (error: unknown) {
    if (sshStatus && !sshStatusReady) await sshStatus.failed();
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed(String(error));
    }
  }
}

/**
 * The upterm already on PATH, as bash finds it, when neither upterm-version nor
 * upterm-repository asks for a particular build; null to download one. Lets a
 * container image or an earlier step supply upterm - from a GitHub Enterprise
 * Server repository, say - without the workflow saying where it is. Found
 * through the same bash every upterm call uses, so it's the binary those calls
 * and the hosted shell run; the version gate and the flag checks still apply.
 */
async function preinstalledUpterm(): Promise<string | null> {
  if (core.getInput('upterm-version').trim() || core.getInput('upterm-repository').trim()) return null;
  try {
    return (await execShellCommand('command -v upterm')).trim() || null;
  } catch {
    // command -v exits 1 for a name it can't find.
    return null;
  }
}

/** Where the upterm this run uses came from, for messages; set by installDependencies(). */
let uptermSource = '';

async function installDependencies(): Promise<void> {
  core.debug('Installing dependencies');
  const preinstalled = await preinstalledUpterm();
  if (preinstalled) {
    uptermSource = `the upterm on PATH (${preinstalled})`;
    core.info(`Using ${uptermSource}: upterm-version and upterm-repository are unset, so nothing is downloaded`);
    return;
  }
  uptermSource = `the one installed from ${uptermRepository()} (upterm-version: ${core.getInput('upterm-version') || 'latest'})`;
  const platformHandlers = {
    linux: async () => {
      const archiveUrl = getUptermDownloadUrl('linux', process.arch);
      const archive = await tc.downloadTool(archiveUrl);
      const extractDir = await tc.extractTar(archive);
      const uptermPath = path.join(extractDir, 'upterm');

      if (!fs.existsSync(uptermPath)) {
        throw new Error(`Downloaded upterm archive does not contain binary at expected path: ${uptermPath}`);
      }

      core.addPath(extractDir);
    },
    win32: async () => {
      const archiveUrl = getUptermDownloadUrl('win32', process.arch);
      const archive = await tc.downloadTool(archiveUrl);
      const extractDir = await tc.extractTar(archive);
      const uptermExePath = path.join(extractDir, 'upterm.exe');

      if (!fs.existsSync(uptermExePath)) {
        throw new Error(`Downloaded upterm archive does not contain upterm.exe at expected path: ${uptermExePath}`);
      }

      core.addPath(extractDir);

      // core.addPath only puts the tool-cache dir on the Node process PATH and
      // on subsequent (non-MSYS2) steps via GITHUB_PATH. The interactive SSH
      // session spawns bash login shells that re-source /etc/profile with the
      // default MSYS2_PATH_TYPE=minimal, which rebuilds PATH and drops that
      // tool-cache dir - so upterm would be missing once the user connects.
      // /usr/bin is always on the minimal MSYS2 PATH (it's where bash lives),
      // so copy the binary there to guarantee it resolves in every MSYS2
      // context. Done via bash `cp` so /usr/bin tracks whichever MSYS2 root
      // the shell uses rather than a hardcoded location.
      await execShellCommand(`cp ${shellEscape(toMsys2Path(uptermExePath))} /usr/bin/upterm.exe`);
    },
    darwin: async () => {
      const archiveUrl = getUptermDownloadUrl('darwin', process.arch);
      const archive = await tc.downloadTool(archiveUrl);
      const extractDir = await tc.extractTar(archive);
      const uptermPath = path.join(extractDir, 'upterm');

      if (!fs.existsSync(uptermPath)) {
        throw new Error(`Downloaded upterm archive does not contain binary at expected path: ${uptermPath}`);
      }

      core.addPath(extractDir);
    }
  };

  const handler = platformHandlers[process.platform as keyof typeof platformHandlers];
  if (!handler) {
    throw new Error(`Unsupported platform: ${process.platform}`);
  }

  try {
    await handler();
    core.debug('Installed dependencies successfully');
  } catch (error) {
    // Installation is the same on every platform: download the upterm release
    // tarball from GitHub and extract it (Windows also copies upterm.exe into
    // MSYS2's /usr/bin so it's on the hosted login shell's PATH). No apt-get,
    // Homebrew or pacman is involved - those were tmux-era guidance.
    const platformGuidance: Record<string, string> = {
      linux: 'Ensure this runner can reach GitHub releases (github.com) to download and extract the upterm tarball',
      darwin: 'Ensure this runner can reach GitHub releases (github.com) to download and extract the upterm tarball',
      win32: "Ensure this runner can reach GitHub releases (github.com) to download upterm.exe, and that it can be copied into MSYS2's /usr/bin"
    };
    const guidance = platformGuidance[process.platform] || '';
    throw new Error(`Failed to install dependencies on ${process.platform}: ${error}\n\n` + (guidance ? `Tip: ${guidance}` : ''));
  }
}

/**
 * Refuse to run against an upterm older than v0.32.0.
 *
 * v0.32.0 is the first upterm whose daemon takes a join timeout after launch
 * (`upterm session set`) and exits 4 for a session that does not exist.
 * Against an older one the post step could not open the join window, and a
 * session that had gone would read as a failed lookup for ever. Older
 * versions are refused, not guessed at - including a version string that
 * cannot be parsed, which v1 only warned about.
 */
async function assertSupportedUptermVersion(): Promise<void> {
  let output: string;
  try {
    output = await execShellCommand('upterm version');
  } catch (error) {
    throw new Error(`Failed to check the version of ${uptermSource}: ${error}\n\nEnsure upterm was installed successfully and is executable on PATH.`);
  }

  const version = parseUptermVersion(output);
  const floor = formatVersion(UPTERM_MIN_VERSION);

  // Refused, not warned about: an unknown version is an unknown answer to
  // "can this upterm enforce the join timeout the action gives it?".
  if (!version) {
    throw new Error(`Could not determine the version of ${uptermSource} from: ${output.trim()}. This version of action-upterm requires upterm >= ${floor}.`);
  }

  if (!isUptermVersionSupported(version)) {
    throw new Error(
      `This version of action-upterm requires upterm >= ${floor} (found ${formatVersion(version)} in ${uptermSource}). ` +
        'Remove the upterm-version input to use the latest release, or pin owenthereal/action-upterm@v2.0.0 to keep using upterm v0.31, or owenthereal/action-upterm@v1 for anything older.'
    );
  }
}

/**
 * limit-access-to-users as given, plus - for limit-access-to-actor - the run's
 * actor and whoever triggered this attempt: on a re-run, github.context.actor
 * stays the original trigger while GITHUB_TRIGGERING_ACTOR is the person who
 * clicked re-run.
 *
 * Actors that are GitHub App bots (logins ending in [bot], which no user login
 * can) are left out: they have no SSH keys, and upterm refuses to start if any
 * user's keys cannot be fetched. Explicit users are passed through untouched,
 * so a mistake there still fails loudly in upterm.
 */
function getAllowedUsers(): string[] {
  const allowedUsers = core
    .getInput('limit-access-to-users')
    .split(/[\s\n,]+/)
    .filter(Boolean);

  if (core.getInput('limit-access-to-actor') === 'true') {
    for (const actor of new Set([github.context.actor, process.env.GITHUB_TRIGGERING_ACTOR])) {
      if (!actor) continue;
      if (actor.endsWith('[bot]')) {
        core.info(`Not adding actor "${actor}": bot accounts have no SSH keys.`);
        continue;
      }
      core.info(`Adding actor "${actor}" to allowed users.`);
      allowedUsers.push(actor);
    }
  }

  return [...new Set(allowedUsers)];
}

/**
 * The command the session hosts, as a CLI suffix.
 *
 * default-shell, when given, on every platform: a container's wrapper shell
 * (/opt/env/bin/bash, say) that sets up the environment itself.
 *
 * Otherwise Windows hosts MSYS2's login bash - what v1's tmux ran - found as
 * /usr/bin/bash because this command line is run by MSYS2 bash.
 *
 * Otherwise, with inherit-path, a bash that reads no startup files. The daemon
 * hands the hosted command this step's environment, PATH included, but $SHELL
 * would source /etc/profile, ~/.bashrc and the like - and in Nix devshells and
 * container images those reset PATH to the system default before the guest's
 * first prompt. Without inherit-path: none, so upterm runs $SHELL.
 */
function hostedCommand(sessionLoopArg: string, sessionRcArg: string): string {
  const defaultShell = core.getInput('default-shell').trim();
  if (defaultShell) return ` -- ${shellEscape(defaultShell)}`;
  if (process.platform === 'win32') return ' -- bash -l';
  if (core.getInput('inherit-path') === 'true') return ` -- /bin/bash --noprofile --norc ${shellEscape(sessionLoopArg)} ${shellEscape(sessionRcArg)}`;
  return '';
}

/**
 * What the bash inherit-path hosts reads in place of ~/.bashrc. It sets
 * nothing about PATH, which is the point of not reading the user's.
 *
 * It tells whoever is on the screen when a shell starts what each way out
 * does: ssh's ~. leaves and keeps the session, the continue file lets the
 * workflow go on, and end-session ends the session for everyone. exit and
 * Ctrl-D only restart the shell (see SESSION_LOOP), so neither can end the
 * session by accident -- in a shared session, Ctrl-D is what a guest who
 * means to leave types.
 *
 * With an idle timeout it says so, and defines keep-session, which claims the
 * session: it turns the idle timeout off, and ending the session is then the
 * claimant's job. With an end time it says when.
 */
export function sessionRc(limits: SessionLimits): string {
  const idleLines = limits.idleMinutes
    ? `  keep-session  keep the session with nobody connected; ending it is then your job
Once a guest has joined, the session ends after ${limits.idleMinutes} minute(s) with nobody connected.
`
    : '';
  const endLine = limits.endBy ? `The session ends at ${limits.endBy}, whoever is connected.\n` : '';
  return `# Written by action-upterm for this session's shell, in place of ~/.bashrc.
# It leaves PATH as the workflow step had it.
cat <<'UPTERM_MOTD'

This is a shared upterm session on a GitHub Actions runner.
  ~.            leave: ssh's escape, typed at the start of a line; the session keeps running
  touch "$GITHUB_WORKSPACE/continue"
                let the workflow continue: the session stays up until the job ends,
                or ends now if the job is already at its end
  end-session   end the session for everyone
${idleLines}exit and Ctrl-D only restart this shell.
${endLine}
UPTERM_MOTD
${limits.idleMinutes ? KEEP_SESSION_FN : ''}end-session() {
  local reply
  if [ -z "\${UPTERM_SESSION_NAME:-}" ]; then
    echo 'end-session: UPTERM_SESSION_NAME is not set, so there is no session to end.' >&2
    return 1
  fi
  read -r -p 'This ends the upterm session for everyone. End it? [y/N] ' reply || return 1
  case $reply in
    [yY]*) upterm session stop "$UPTERM_SESSION_NAME" ;;
    *) echo 'Not ending the session.' ;;
  esac
}
`;
}

/** keep-session, for sessionRc() with an idle timeout. */
const KEEP_SESSION_FN = `keep-session() {
  local reply
  if [ -z "\${UPTERM_SESSION_NAME:-}" ]; then
    echo 'keep-session: UPTERM_SESSION_NAME is not set, so there is no session to keep.' >&2
    return 1
  fi
  echo 'keep-session turns off the idle timeout: the session then stays up with nobody connected,'
  echo 'until the job ends. Ending it is your job: end-session, or touch the continue file.'
  read -r -p 'Keep the session? [y/N] ' reply || return 1
  case $reply in
    [yY]*) upterm session set "$UPTERM_SESSION_NAME" --idle-timeout 0 ;;
    *) echo 'Not changed.' ;;
  esac
}
`;

/**
 * The command the session hosts with inherit-path, given sessionRc()'s path.
 * upterm ends the session when its command exits, so this keeps a shell
 * running: one that exits -- exit, Ctrl-D, a crash, a kill -- is replaced by a
 * new one. The session ends deliberately instead: end-session, the post step,
 * or upterm's join timeout, each of which hangs this up as well.
 *
 * A shell that keeps exiting at once -- one that can't start -- ends the
 * session after five tries rather than spinning.
 */
export const SESSION_LOOP = `# Written by action-upterm: the command its upterm session hosts.
# Job control, so that each shell is given the terminal and the loop takes it
# back when the shell exits: left with the dead shell's process group, the
# terminal would leave the next shell in the background, unable to read.
set -m
quick=0
while :; do
  started=$SECONDS
  /bin/bash --noprofile --rcfile "$1" -i
  if [ $((SECONDS - started)) -lt 2 ]; then
    quick=$((quick + 1))
    if [ "$quick" -ge 5 ]; then
      echo 'upterm: the shell keeps exiting as soon as it starts; ending the session.' >&2
      exit 1
    fi
  else
    quick=0
  fi
  printf '\\n%s\\n' 'The shell exited; starting a new one. To end the session for everyone: end-session'
done
`;

/**
 * The GitHub Enterprise Server this run is on, as host[:port], or null on
 * github.com. GITHUB_SERVER_URL is set on every runner.
 */
function enterpriseHost(): string | null {
  const serverUrl = process.env.GITHUB_SERVER_URL || '';
  if (!serverUrl || /^https?:\/\/github\.com\/?$/i.test(serverUrl)) return null;
  try {
    return new URL(serverUrl).host;
  } catch {
    core.warning(`Could not parse GITHUB_SERVER_URL=${serverUrl}; authorizing users on github.com.`);
    return null;
  }
}

/**
 * The flags that limit who can join, as a CLI suffix; none for no users and no
 * keys.
 *
 * authorized-keys' keys go in an authorized_keys file, --authorized-keys, which
 * upterm combines with --authorized-user: a guest with either gets in.
 *
 * github.com: --authorized-user github:NAME, and upterm fetches the keys.
 *
 * GitHub Enterprise Server: this step fetches the keys with github-token,
 * through the instance's API (GITHUB_API_URL, which Octokit targets), and hands
 * upterm an authorized_keys file. Not --authorized-user github:NAME@HOST with
 * the token in GH_ENTERPRISE_TOKEN: the daemon passes its environment to the
 * hosted shell, so every guest could read the token. Without a token, upterm
 * fetches anonymously, which an instance in private mode refuses.
 *
 * Any user whose keys cannot be fetched, or who has none, fails the launch, as
 * upterm does for --authorized-user: a partial set could narrow "only alice
 * and bob" to "only alice" without anyone noticing.
 */
async function authorizationFlags(allowedUsers: string[], extraKeys: AuthorizedKey[], configDir: string, configDirArg: string): Promise<string> {
  const {flags, lines} = await userAuthorization(allowedUsers);
  lines.push(...extraKeys.map(key => key.line));
  if (lines.length === 0) return flags;

  fs.writeFileSync(path.join(configDir, 'authorized_keys'), lines.join('\n') + '\n', {mode: 0o600});
  return `${flags} --authorized-keys ${shellEscape(`${configDirArg}/authorized_keys`)}`;
}

/** The users' part of authorizationFlags(): --authorized-user flags, or the authorized_keys lines fetched on GHES. */
async function userAuthorization(allowedUsers: string[]): Promise<{flags: string; lines: string[]}> {
  const lines: string[] = [];
  if (allowedUsers.length === 0) return {flags: '', lines};

  const host = enterpriseHost();
  if (!host) return {flags: allowedUsers.map(user => ` --authorized-user ${shellEscape(`github:${user}`)}`).join(''), lines};

  const token = core.getInput('github-token') || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (!token) {
    core.warning(`No github-token for ${host}: upterm will fetch SSH keys anonymously, which fails on an instance in private mode.`);
    return {flags: allowedUsers.map(user => ` --authorized-user ${shellEscape(`github:${user}@${host}`)}`).join(''), lines};
  }

  const octokit = github.getOctokit(token);
  const failures: string[] = [];
  for (const username of allowedUsers) {
    try {
      const keys = await octokit.paginate(octokit.rest.users.listPublicKeysForUser, {username, per_page: 100});
      if (keys.length === 0) {
        failures.push(`${username}: no public SSH keys on ${host}`);
        continue;
      }
      core.info(`Fetched ${keys.length} SSH key(s) for ${username} from ${host}`);
      for (const k of keys) lines.push(`${k.key} ${username}@${host}`);
    } catch (error) {
      failures.push(`${username}: ${error}`);
    }
  }
  if (failures.length) {
    throw new Error(`Could not authorize every user in limit-access-to-users / limit-access-to-actor:\n  ${failures.join('\n  ')}`);
  }
  return {flags: '', lines};
}

/** ` --allow-exec` with allow-exec, nothing otherwise. */
function allowExecFlag(): string {
  return core.getInput('allow-exec') === 'true' ? ' --allow-exec' : '';
}

/** ` --idle-timeout Nm` and ` --end-at T` for the limits, nothing for none. */
function sessionLimitFlags(limits: SessionLimits): string {
  return (limits.idleMinutes ? ` --idle-timeout ${limits.idleMinutes}m` : '') + (limits.endBy ? ` --end-at ${shellEscape(limits.endBy)}` : '');
}

/**
 * `upterm host --help`, for the flags that no upterm release from
 * owenthereal/upterm has yet: the binary is asked, not its version. Empty if
 * it fails.
 */
async function uptermHostHelp(): Promise<string> {
  try {
    return await execShellCommand('upterm host --help', {quiet: true});
  } catch (error) {
    core.debug(`upterm host --help failed: ${error}`);
    return '';
  }
}

/** Where upterm came from, for a message saying it lacks a flag. */
function uptermOrigin(): string {
  return uptermSource;
}

/**
 * Refuse allow-exec against an upterm that has no --allow-exec, before the
 * launch: upterm would reject the unknown flag there, with a message about the
 * flag rather than about which upterm to use.
 */
function assertAllowExecSupported(help: string): void {
  if (core.getInput('allow-exec') !== 'true') return;
  if (!help.includes('--allow-exec')) {
    throw new Error(`allow-exec needs an upterm with --allow-exec, and ${uptermOrigin()} has none. Set upterm-repository and upterm-version to a release that has it.`);
  }
}

/**
 * The limits the installed upterm can enforce. end-by, or an idle timeout set
 * to anything but its default, against an upterm without the flag fails before
 * the launch, as allow-exec does: the workflow asked for a limit it would not
 * get. The default idle timeout is dropped with a note instead, so that an
 * upterm release without --idle-timeout still works as before.
 */
function supportedSessionLimits(requested: SessionLimits, help: string): SessionLimits {
  const limits = {...requested};
  const fix = 'Set upterm-repository and upterm-version to a release that has it';
  if (limits.endBy && !help.includes('--end-at')) {
    throw new Error(`end-by needs an upterm with --end-at, and ${uptermOrigin()} has none. ${fix}, or remove end-by.`);
  }
  if (limits.idleMinutes && !help.includes('--idle-timeout')) {
    if (limits.idleExplicit) {
      throw new Error(`idle-timeout-minutes needs an upterm with --idle-timeout, and ${uptermOrigin()} has none. ${fix}, or set idle-timeout-minutes to 0.`);
    }
    core.info(`No idle timeout: ${uptermOrigin()} has no --idle-timeout, so the session is not ended when its guests have gone.`);
    limits.idleMinutes = 0;
  }
  return limits;
}

/**
 * The session's limits, for whoever joins, in the log, the job summary and
 * detached mode's notice: a program that joined over exec reads none of the
 * session shell's message, so this is where it learns how to keep the session.
 */
export function limitsLines(limits: SessionLimits, name: string): string[] {
  const lines: string[] = [];
  if (limits.idleMinutes) {
    lines.push(
      `Idle timeout: once a guest has joined, the session ends after ${limits.idleMinutes} minute(s) with nobody connected (a guest's command counts while it runs). ` +
        `To keep it, run: upterm session set ${name} --idle-timeout 0 -- ending it is then your job: upterm session stop ${name}`
    );
  }
  if (limits.endBy) lines.push(`End time: the session ends at ${limits.endBy}, whoever is connected.`);
  return lines;
}

/**
 * `--join-timeout Nm` for an attached launch with wait-timeout-minutes above
 * 0; nothing otherwise. upterm counts it from readiness and ends the session
 * itself if no guest has joined by then; 0 means no timeout to upterm, and
 * here too. Detached mode never passes it: a window counted from launch would
 * end the session mid-build, so its window opens in the post step instead
 * (armJoinTimeout).
 */
function launchJoinTimeoutFlag(): string {
  if (core.getInput('detached') === 'true') return '';
  const minutes = parseInt(core.getInput('wait-timeout-minutes') || '0', 10);
  return minutes > 0 ? ` --join-timeout ${minutes}m` : '';
}

/**
 * Start this run's session in the background and return what upterm reports
 * for it.
 *
 * `upterm host --detach` returns only once the daemon has started the command
 * and written the ready record, so its JSON - the same shape `session info -o
 * json` prints - is already a usable session: no readiness polling. The daemon
 * outlives this step on every platform without help (see the Windows notes in
 * ARCHITECTURE.md), and the runner's orphan sweep reaps it at the end of the job.
 */
async function launchSession(uptermServer: string, allowedUsers: string[], extraKeys: AuthorizedKey[], limits: SessionLimits): Promise<SessionInfo> {
  const dirs = getUptermDirs();
  fs.mkdirSync(dirs.runtime, {recursive: true});
  fs.mkdirSync(dirs.state, {recursive: true});
  fs.mkdirSync(dirs.config, {recursive: true});
  const xdg = exportXdgEnvironment();

  // validateInputs() already rejected the Error case at startup, before
  // installDependencies() downloaded anything; this call cannot disagree,
  // since it is a pure function of the same two inputs. It is re-run here
  // (rather than threaded through as a parameter) only to get its string
  // result, not to re-check it.
  const knownHosts = knownHostsFor(uptermServer, core.getInput('known-hosts'));
  if (knownHosts instanceof Error) throw knownHosts;
  // Written into the action's own config directory, not ~/.ssh: the runner's
  // file belongs to the job, and upterm is told exactly which file to trust.
  //
  // Two spellings of one path, deliberately: the native one for this process's
  // own write, and xdg.config's already-converted one for the command line,
  // because every upterm call goes through bash. exportXdgEnvironment owns that
  // conversion and its comment says so -- do not add a second
  // `win32 ? toMsys2Path : toShellPath` here.
  fs.writeFileSync(path.join(dirs.config, 'known_hosts'), knownHosts + '\n', {mode: 0o600});
  const knownHostsArg = `${xdg.config}/known_hosts`;
  fs.writeFileSync(path.join(dirs.config, 'session.bashrc'), sessionRc(limits), {mode: 0o600});
  fs.writeFileSync(path.join(dirs.config, 'session.sh'), SESSION_LOOP, {mode: 0o600});
  const sessionRcArg = `${xdg.config}/session.bashrc`;
  const sessionLoopArg = `${xdg.config}/session.sh`;

  const auth = await authorizationFlags(allowedUsers, extraKeys, dirs.config, xdg.config);
  // The runner hands this process its inputs as INPUT_* variables, and the
  // daemon passes its environment on to the hosted shell: left in place,
  // github-token (the job's token by default) would be readable by every
  // guest, on github.com as much as on GHES. authorizationFlags() has already
  // read it, and nothing after the launch does.
  delete process.env['INPUT_GITHUB-TOKEN'];
  // getSessionName() is gha- + 8 hex characters: shell-safe by construction.
  const cmd = `upterm host --detach --accept --output json --name ${getSessionName()} --known-hosts ${shellEscape(knownHostsArg)} --server ${shellEscape(uptermServer)}${auth}${allowExecFlag()}${launchJoinTimeoutFlag()}${sessionLimitFlags(limits)}${hostedCommand(sessionLoopArg, sessionRcArg)}`;

  core.info(`Creating a new session. Connecting to upterm server ${uptermServer}`);
  // Evidence for the post step that there may be a session to stop. Saved
  // before the launch: a launch that fails half way can still leave one.
  core.saveState('sessionStarted', 'true');

  let output: string;
  try {
    output = await execShellCommand(cmd, {quiet: true});
  } catch (error) {
    throw new Error(`Failed to start the upterm session: ${error}\n\n${await collectDiagnostics()}`);
  }

  const session = parseSessionInfo(output);
  // A terminal status must fail even with an sshCommand: upterm's printStarted
  // can report "disconnected" - the record's status the instant the tunnel
  // dropped - alongside a claim captured moments earlier that still carries an
  // sshCommand. A connect string for a session already gone can never connect.
  if (isTerminal(session.status) || !session.sshCommand) {
    throw new Error(await collectDiagnostics(session));
  }
  return session;
}

/**
 * Build the readiness-failure report.
 *
 * Takes the session readiness last observed, when its last poll saw one: a
 * second lookup could disagree with the one that decided to give up. Falls
 * back to a fresh lookup otherwise.
 */
async function collectDiagnostics(observed?: SessionInfo): Promise<string> {
  const dirs = getUptermDirs();
  const name = getSessionName();

  let lookupFailure = '';
  const session =
    observed ??
    (await getSession(name).catch(error => {
      lookupFailure = `- Session lookup failed: ${error}\n`;
      return null;
    }));

  // A session that ended is not one that was slow: a misconfigured
  // upterm-server ends it on the first poll, with retries to spare.
  const headline = session && isTerminal(session.status) ? `Upterm session ended before it became ready (status: ${session.status}).` : 'Upterm did not start a usable session.';
  let diagnostics = `${headline}\n\nDiagnostics:\n`;

  diagnostics += `- Upterm data directory: ${dirs.base}\n`;
  diagnostics += `- Session name: ${name}\n`;
  diagnostics += lookupFailure;

  diagnostics += `- Session status: ${session ? session.status : 'no session record found'}\n`;
  // Only meaningful for a session that should still be answering: a terminal
  // one has no admin socket left to query, so the absence of live detail there
  // is expected, not a failure.
  if (session && !isTerminal(session.status) && !session.hasLiveDetail) diagnostics += '- Upterm answered from its record only; its admin query did not succeed\n';
  if (session?.reason) diagnostics += `- Reason: ${session.reason}\n`;
  if (session?.exitCode !== undefined) diagnostics += `- Exit code: ${session.exitCode}\n`;
  if (session?.signal) diagnostics += `- Signal: ${session.signal}\n`;

  // upterm writes its log under XDG_STATE_HOME, not the runtime dir - the old
  // path never existed, so this section was always silently omitted.
  //
  // Guarded: an unreadable log must cost only its own section. Unguarded, the
  // error escapes this function and replaces the entire report.
  if (session?.logPath && fs.existsSync(session.logPath)) {
    try {
      diagnostics += `- Upterm log:\n${fs.readFileSync(session.logPath, 'utf8')}\n`;
    } catch (error) {
      diagnostics += `- Could not read upterm log (${session.logPath}): ${error}\n`;
    }
  }

  // Check if upterm is in PATH
  try {
    const uptermVersion = await execShellCommand('upterm version 2>&1 || echo "upterm not found in PATH"');
    diagnostics += `- Upterm binary check: ${uptermVersion.trim()}\n`;
  } catch (error) {
    diagnostics += `- Could not check upterm binary: ${error}\n`;
  }

  // Check environment
  const xdgPathConverter = process.platform === 'win32' ? toMsys2Path : toShellPath;
  diagnostics += `- XDG_RUNTIME_DIR (passed to upterm): ${xdgPathConverter(dirs.runtime)}\n`;
  diagnostics += `- XDG_RUNTIME_DIR (actual directory): ${dirs.runtime}\n`;
  diagnostics += `- USER: ${process.env.USER || 'not set'}\n`;
  diagnostics += `- UID: ${process.getuid ? process.getuid() : 'unknown'}\n`;
  diagnostics += `- Platform: ${process.platform}\n`;

  diagnostics += '\n=== Troubleshooting Steps ===\n';
  diagnostics += '1. Check upterm is installed and in PATH\n';
  diagnostics += '2. Verify upterm-server setting is correct\n';
  diagnostics += '3. Check network connectivity to upterm server\n';
  diagnostics += '4. Review the logs above for specific error messages\n';
  diagnostics += '5. On Windows: Verify MSYS2 environment is working\n';

  diagnostics += '\nPlease report this issue with the above diagnostics at: https://github.com/owenthereal/action-upterm/issues';
  return diagnostics;
}

/**
 * One lookup per poll.
 *
 * Three outcomes, deliberately distinct. Collapsing 'unknown' into 'gone'
 * would make a transient registry hiccup end a live debugging session - the
 * exact failure this whole change exists to remove.
 */
type PollResult = {kind: 'session'; session: SessionInfo} | {kind: 'gone'} | {kind: 'unknown'};

/**
 * Consecutive failed lookups, reset by the first success.
 *
 * 'unknown' deliberately ends nothing, so a lookup that fails on EVERY
 * iteration leaves a loop with no exit but the continue file. Warning makes
 * that visible to a human who can act on it; the deferral itself is not
 * negotiable, because ending the wait on an unknown would let teardown stop a
 * session a developer is attached to.
 */
let consecutiveUnknownPolls = 0;

async function pollSession(): Promise<PollResult> {
  try {
    const session = await getSession(getSessionName());
    consecutiveUnknownPolls = 0;
    return session ? {kind: 'session', session} : {kind: 'gone'};
  } catch (error) {
    consecutiveUnknownPolls++;
    // Warn on the first failure, then roughly once a minute. core.debug alone is
    // invisible at default verbosity, which is how this failure mode stayed
    // silent.
    if (consecutiveUnknownPolls === 1 || consecutiveUnknownPolls % UNKNOWN_POLL_WARN_INTERVAL === 0) {
      core.warning(`Could not query the upterm session (attempt ${consecutiveUnknownPolls}): ${error}. Still waiting; the session may still be live.`);
    } else {
      core.debug(`Session lookup failed, treating as unknown: ${error}`);
    }
    return {kind: 'unknown'};
  }
}

async function outputSshCommand(session: SessionInfo, limits: string[]): Promise<string | null> {
  const sshCommand = session.sshCommand;
  if (!sshCommand) {
    core.warning('Upterm reported a session without an SSH command');
    return null;
  }

  // Join first, as upterm's own view does. Absent before upterm v0.38.0, and
  // for a relay URL with a path: the ssh line alone, as before.
  const joinCommand = session.joinCommand;
  if (joinCommand) {
    core.setOutput('join-command', joinCommand);
    core.info(`Join command available as output: ${joinCommand}`);
  }
  core.setOutput('ssh-command', sshCommand);
  core.info(`SSH command available as output: ${sshCommand}`);
  // The job summary is a convenience. write() throws when GITHUB_STEP_SUMMARY
  // is unset (older GHES, some runner setups), and that must not fail a
  // session that is already up.
  try {
    const summary = core.summary.addHeading('Upterm SSH Connection');
    if (joinCommand) summary.addRaw('Join:', true).addCodeBlock(joinCommand, 'bash').addRaw('SSH:', true);
    summary.addCodeBlock(sshCommand, 'bash').addRaw(`\n\nConnect with: ${joinCommand ? `<code>${joinCommand}</code> or ` : ''}<code>${sshCommand}</code>`);
    if (limits.length) summary.addList(limits);
    await summary.write();
  } catch (error) {
    core.debug(`Could not write the job summary: ${error}`);
  }
  return sshCommand;
}

async function startUptermSession(allowedUsers: string[], extraKeys: AuthorizedKey[], limits: SessionLimits): Promise<SessionInfo> {
  const session = await launchSession(core.getInput('upterm-server'), allowedUsers, extraKeys, limits);
  const lines = limitsLines(limits, getSessionName());
  await outputSshCommand(session, lines);
  for (const line of lines) core.info(line);
  return session;
}

/** Log the end of a session: unreachable, ended by upterm's join timeout, or quit. */
function logSessionEnded(session: SessionInfo): void {
  if (session.status === 'disconnected') {
    // Unrecoverable: the host keeps running but its connect string cannot
    // connect, and upterm has no path back to ready.
    core.warning(`upterm lost its connection to the server; this session can no longer be reached${session.tunnelError ? ` (${session.tunnelError})` : ''}`);
    return;
  }
  if (session.reason === 'join_timeout') {
    core.warning(`Timed out waiting for client to connect${session.joinTimeout ? ` (join timeout ${session.joinTimeout})` : ''}`);
    core.info('Upterm session timed out - no client connected within the specified wait-timeout-minutes');
    return;
  }
  if (session.reason === 'idle_timeout') {
    core.info(`upterm ended the session: its guests had gone, and nobody was connected for the idle timeout${session.idleTimeout ? ` (${session.idleTimeout})` : ''} - see idle-timeout-minutes`);
    return;
  }
  if (session.reason === 'deadline') {
    core.warning(`upterm ended the session at its end time${session.endAt ? ` (${session.endAt})` : ''}, set by end-by, whoever was connected`);
    return;
  }
  core.info("Exiting debugging session: 'upterm' quit");
  if (session.reason && session.reason !== 'unknown') core.info(`Reason: ${session.reason}`);
  if (session.exitCode !== undefined) core.info(`Exit code: ${session.exitCode}`);
  if (session.signal) core.info(`Signal: ${session.signal}`);
}

/** Each continue file's mtime when the session launched; null if it was not there. */
type ContinueFilesSnapshot = Record<string, number | null>;

function continueFilePaths(): string[] {
  const root = process.platform === 'win32' ? CONTINUE_FILE_PATHS.win32 : CONTINUE_FILE_PATHS.unix;
  // A Set: with GITHUB_WORKSPACE unset, both are /continue.
  return [...new Set([root, path.join(process.env.GITHUB_WORKSPACE ?? '/', 'continue')])];
}

/**
 * A continue file's mtime, or null if it is not there. An fs error (EIO,
 * ELOOP, ESTALE on NFS) reads as not there, as it did for existsSync: like a
 * failed session lookup, it says nothing about the session, and throwing would
 * end the wait - and have teardown stop a session a guest may be using.
 */
function continueFileMtime(p: string): number | null {
  try {
    return fs.statSync(p, {throwIfNoEntry: false})?.mtimeMs ?? null;
  } catch (error) {
    core.debug(`Could not stat ${p}, treating it as absent: ${error}`);
    return null;
  }
}

/**
 * Record the continue files as they are just before the launch, for
 * checkContinueFiles(). Saved for detached mode's post step, which compares
 * against the launch too - a file touched during the job's remaining steps has
 * already said not to wait.
 */
function snapshotContinueFiles(): ContinueFilesSnapshot {
  const snapshot: ContinueFilesSnapshot = Object.fromEntries(continueFilePaths().map(p => [p, continueFileMtime(p)]));
  core.saveState('continueFilesAtLaunch', JSON.stringify(snapshot));
  return snapshot;
}

/** Main's snapshot, in the post step. Missing or unreadable: none, so every continue file counts, as before. */
function savedContinueFilesSnapshot(): ContinueFilesSnapshot {
  try {
    const saved = JSON.parse(core.getState('continueFilesAtLaunch') || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

interface ContinueFiles {
  touched: boolean;
  // Continue files that are there but unchanged since the launch.
  stale: string[];
}

/**
 * Whether a continue file was created or touched since the launch.
 *
 * Existing is not enough (issue #10): a continue file outlives the session it
 * resumed - into a later action-upterm step in the same job, and on a
 * self-hosted runner into later jobs, where a `sudo touch /continue` is not one
 * the action could delete - and would end a new session's wait before anyone
 * could join. `touch` gives a file already there a new mtime, so touching a
 * stale one again counts.
 *
 * Compared with the file's own mtime at launch, not with the clock: an mtime
 * can come from another clock (an NFS server's), or be set to anything (cp -p,
 * touch -d), and what matters is only that it changed.
 */
function checkContinueFiles(atLaunch: ContinueFilesSnapshot): ContinueFiles {
  const stale: string[] = [];
  for (const p of continueFilePaths()) {
    const mtime = continueFileMtime(p);
    if (mtime === null) continue;
    if (mtime !== atLaunch[p]) return {touched: true, stale: []};
    stale.push(p);
  }
  return {touched: false, stale};
}

/**
 * Ask upterm to end this run's session. Never throws: it is called from
 * teardown and from a signal handler - never from the wait, which only
 * observes - and in neither may upterm's own exit code, or a transient
 * failure, fail the job.
 *
 * `session stop` itself exits 0 and prints "has already ended" for a session
 * whose record is still there but no longer held (an ordinary completed
 * session); it exits 4 only when no record exists at all - which a launch
 * that failed before any record was written, or a fully reaped session, both
 * produce. That case is expected, not a failure: treated as a quiet no-op
 * (core.debug), exactly as getSession() does for lookups.
 */
async function stopSession(): Promise<void> {
  const name = getSessionName();
  try {
    // Unescaped, as in the launch: generateSessionName() yields gha- + 8 hex
    // characters, shell-safe by construction.
    await execShellCommand(`upterm session stop ${name}`, {quiet: true});
  } catch (error) {
    if (isNoSuchSession(error)) {
      core.debug(`upterm session ${name} was never started or is already fully gone: ${error}`);
      return;
    }
    core.warning(`Could not stop upterm session ${name}: ${error}`);
  }
}

/** wait-timeout-minutes in detached mode's post step: 10 minutes when unset or 0, as in v1. */
function detachedJoinTimeoutMinutes(): number {
  const minutes = parseInt(core.getInput('wait-timeout-minutes') || '10', 10);
  return isNaN(minutes) || minutes <= 0 ? 10 : minutes;
}

/**
 * Open detached mode's join window, now that the job's regular steps are done.
 * upterm owns the deadline from here; the action only reports what it said.
 *
 * Returns false only when upterm has no session by this name (exit 4): there
 * is nothing to wait for. Any other failure - in practice "could not confirm",
 * a daemon that did not answer in time - may or may not have taken effect, so
 * it is warned about and the wait runs anyway, bounded by the job's own
 * timeout. Not retried: a daemon that could not answer once is unlikely to
 * answer a retry, and the wait's log shows whether a deadline is counting.
 */
async function armJoinTimeout(): Promise<boolean> {
  const name = getSessionName();
  const minutes = detachedJoinTimeoutMinutes();
  try {
    const out = await execShellCommand(`upterm session set ${name} --join-timeout ${minutes}m`, {quiet: true});
    // upterm answers in one line that names the session ("session NAME ends
    // at…", "session NAME: …"); on Windows the login shell can print before
    // and after it, so pick it by name rather than by position.
    const answer = out
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.startsWith(`session ${name} `) || line.startsWith(`session ${name}:`));
    if (answer) core.info(answer);
    return true;
  } catch (error) {
    if (isNoSuchSession(error)) {
      core.info("Exiting debugging session: 'upterm' quit");
      return false;
    }
    core.warning(`Could not confirm the ${minutes}-minute join timeout for upterm session ${name}; it may or may not have taken effect. Waiting anyway: the job's timeout-minutes bounds this wait. ${error}`);
    return true;
  }
}

type WaitEnd = 'continue' | 'ended' | 'timeout';

/**
 * Wait for this run's session to end, or for the continue file. Observes only:
 * upterm alone ends a session nobody joined, at its own deadline, so no guest
 * can be kicked between a read and a stop, and nothing here stops a session.
 *
 * Logs the time left before upterm's joinDeadline and, once, the first join.
 * "Has a guest ever joined" is upterm's firstGuestJoinedAt, never guestCount,
 * and it latches: upterm disables the timeout for good at the first join, so
 * no later response - a stale record included - may bring the countdown back.
 *
 * A failed lookup ('unknown') ends nothing: it says nothing about who is there.
 *
 * While upterm redials, logs its raw error each time the reason or the error
 * changes, not on every poll, and again for a new outage, even one whose
 * recovery fell between two polls.
 *
 * Only a continue file created or touched since the launch (`atLaunch`) ends
 * the wait; one left from before is warned about, once.
 *
 * A `deadline` (epoch ms) ends the wait too, leaving the session running: the
 * wait step's timeout-minutes.
 */
async function waitForSession(message: string, atLaunch: ContinueFilesSnapshot, deadline?: number): Promise<WaitEnd> {
  let joined = false;
  let staleReported = false;
  let lastOutage: string | null = null;
  let endingPolls = 0;

  /*eslint no-constant-condition: ["error", { "checkLoops": false }]*/
  while (true) {
    if (deadline !== undefined && Date.now() >= deadline) return 'timeout';

    const continueFiles = checkContinueFiles(atLaunch);
    if (continueFiles.touched) {
      core.info("Exiting debugging session because '/continue' file was created");
      return 'continue';
    }
    if (continueFiles.stale.length && !staleReported) {
      staleReported = true;
      core.warning(`Ignoring ${continueFiles.stale.join(' and ')}: it was there before this session started. Touch it again to resume the workflow.`);
    }

    const poll = await pollSession();
    if (poll.kind === 'gone') {
      core.info("Exiting debugging session: 'upterm' quit");
      return 'ended';
    }
    if (poll.kind === 'session') {
      if (isTerminal(poll.session.status)) {
        // upterm v0.38.0+ says ending as teardown begins and records why only
        // in its final write: reported now, a join timeout would read as a quit.
        if (outcomePending(poll.session) && endingPolls < ENDING_OUTCOME_POLLS) {
          endingPolls++;
          core.info(`Session ${poll.session.name} (${statusLabel(poll.session)})`);
          await sleep(SESSION_STATUS_POLL_INTERVAL);
          continue;
        }
        logSessionEnded(poll.session);
        return 'ended';
      }
      if (!joined && hasGuestJoined(poll.session)) {
        joined = true;
        core.info(`A guest joined at ${poll.session.firstGuestJoinedAt}; automatic join timeout disabled`);
      }
      if (poll.session.status === 'reconnecting') {
        const tunnelDown = tunnelDownLine(poll.session);
        // An outage is told apart by when it began.
        const outage = tunnelDown && `${poll.session.tunnelLostAt ?? ''} ${tunnelDown}`;
        if (tunnelDown && outage !== lastOutage) {
          core.info(tunnelDown);
          lastOutage = outage;
        }
      } else {
        lastOutage = null;
      }
      // Evidence in the log that this process resolved the session main published.
      core.info(`Session ${poll.session.name} (${statusLabel(poll.session)})`);
      console.log(`${waitStatusLine(poll.session, joined, Date.now())}\n${message}`);
    }

    await sleep(SESSION_STATUS_POLL_INTERVAL);
  }
}

async function runDetachedMode(session: SessionInfo, continueFilesAtLaunch: ContinueFilesSnapshot, limits: SessionLimits): Promise<void> {
  core.debug('Entering detached mode');

  // launchSession() already proved this session has a usable connect string.
  // Re-querying here would let a transient admin-query failure fail a healthy
  // session moments after startup succeeded.
  //
  // Emit the notice once; use plain text for the post-action loop
  // to avoid creating duplicate annotations in the GitHub Actions UI.
  const message = connectLines(session);
  core.notice([message, ...limitsLines(limits, getSessionName())].join('\n'));

  // Save state for the POST action
  core.saveState('message', message);

  // And for the wait step, which is another action and cannot read this one's
  // state. exportXdgEnvironment() already ran in launchSession().
  const handoff: DetachedSessionHandoff = {
    name: getSessionName(),
    xdg: {runtime: process.env.XDG_RUNTIME_DIR || '', state: process.env.XDG_STATE_HOME || '', config: process.env.XDG_CONFIG_HOME || ''},
    continueFilesAtLaunch,
    message
  };
  core.exportVariable(DETACHED_SESSION_ENV, JSON.stringify(handoff));

  console.log(message);
  core.info('Detached mode: workflow will continue while upterm session is active');
}

/** What detached mode leaves in DETACHED_SESSION_ENV for the wait step. */
interface DetachedSessionHandoff {
  name: string;
  xdg: XdgPaths;
  continueFilesAtLaunch: ContinueFilesSnapshot;
  message: string;
}

const DETACHED_SESSION_ENV = 'UPTERM_ACTION_DETACHED_SESSION';

/**
 * The wait step (wait/action.yml): hold the job at this step until the
 * detached session started earlier in the job ends, a continue file is
 * touched, or timeout-minutes pass - so that inline cleanup steps can run
 * after a debugging session rather than before it.
 *
 * Only observes, like the post step's wait: the session is left running on a
 * timeout or a continue file, and detached mode's post step still owns its end.
 */
async function runWaitStep(): Promise<void> {
  const raw = process.env[DETACHED_SESSION_ENV];
  if (!raw) {
    core.info('No detached upterm session was started earlier in this job; nothing to wait for.');
    return;
  }

  let handoff: DetachedSessionHandoff;
  try {
    handoff = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Could not read ${DETACHED_SESSION_ENV}: ${error}`);
  }

  sessionNameCache = handoff.name;
  process.env.XDG_RUNTIME_DIR = handoff.xdg.runtime;
  process.env.XDG_STATE_HOME = handoff.xdg.state;
  process.env.XDG_CONFIG_HOME = handoff.xdg.config;

  const minutes = parseInt(core.getInput('timeout-minutes') || '120', 10);
  if (isNaN(minutes) || minutes <= 0) {
    throw new Error('timeout-minutes must be a positive integer');
  }

  core.info(`Holding the workflow here until upterm session ${handoff.name} ends, a continue file is touched, or ${minutes} minute(s) pass.`);
  const end = await waitForSession(handoff.message, handoff.continueFilesAtLaunch ?? {}, Date.now() + minutes * 60_000);
  if (end === 'timeout') {
    core.warning(`Stopped waiting for upterm session ${handoff.name} after ${minutes} minute(s); it is still running, and the post step will wait for it.`);
  }
}

/**
 * Remove this run's private directories.
 *
 * Guarded: rmSync(force) suppresses only ENOENT and defaults to maxRetries 0,
 * so on Windows - where the upterm process this run started can still be
 * releasing its own open handle on state/upterm/upterm.log a moment after
 * `session stop` returns, more strictly enforced there than on POSIX - an
 * unguarded EBUSY would fail a job whose debug session succeeded.
 */
function cleanupUptermData(): void {
  for (const key of ['uptermBaseDir', 'uptermRuntimeDir']) {
    const dir = core.getState(key);
    if (!dir) continue;
    try {
      fs.rmSync(dir, {recursive: true, force: true});
    } catch (error) {
      core.debug(`Could not remove ${dir}: ${error}`);
    }
  }
}

/**
 * Stop the session this run started, then remove its directories. Order
 * matters: the runtime directory holds the session's live sockets.
 *
 * Guarded by sessionStarted: isPost is saved before installation, and post-if
 * is "!cancelled()", so a failed download or a rejected upterm version reaches
 * here having started nothing. The directories are ours either way.
 */
async function finalizeSession(): Promise<void> {
  if (core.getState('sessionStarted') === 'true') {
    // The post step is a fresh process: session stop finds the session through
    // XDG_STATE_HOME, which only main had exported so far.
    exportXdgEnvironment();
    await stopSession();
    await SshCommandStatus.forPost()?.ended();
  }
  cleanupUptermData();
}

async function runPost(): Promise<void> {
  try {
    const message = core.getState('message');
    // Non-detached runs save no message: there is nothing to wait for, but the
    // session and its directories still need tearing down in the finally.
    if (!message) return;

    exportXdgEnvironment();

    // The runner interrupts a post step it is cancelling. Stop the session on the
    // way out - through bash, like every other upterm call, because on Windows the
    // exported XDG paths are MSYS-form and only a bash launch converts them.
    const shutdown = async () => {
      core.error('Got signal');
      await stopSession();
      process.exit(1);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    core.debug('Waiting for session to end');

    if (await armJoinTimeout()) await waitForSession(message, savedContinueFilesSnapshot());
  } finally {
    await finalizeSession();
  }
}
