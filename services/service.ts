import 'core-js/stable';
import 'regenerator-runtime/runtime';

import fs from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import child_process from 'child_process';

// @ts-expect-error
import { Promise } from 'bluebird'; // eslint-disable-line @typescript-eslint/no-redeclare
import progress from 'progress-stream';
import Service, { Message } from 'webos-service';

import { asyncStat, asyncExecFile, asyncPipeline, asyncUnlink, asyncWriteFile, asyncReadFile, asyncChmod, asyncMkdir } from './adapter';
import { fetchWrapper } from './fetch-wrapper';

import rootAppInfo from '../appinfo.json';
import serviceInfo from './services.json';
import { makeError, makeSuccess } from './protocol';
import ServiceRemote from './webos-service-remote';
import FakeActivityManager from './fake-activity-manager';
import {
  applyConfigPatch,
  AutoUpdateConfigPatch,
  CatalogPackage,
  clearFailure,
  createDefaultConfig,
  createDefaultState,
  fetchCatalogWithCache,
  planUpdates,
  pruneRepoCache,
  readAutoUpdateConfig,
  readAutoUpdateState,
  recordFailure,
  resolvePackageDownload,
  writeAutoUpdateConfig,
  writeAutoUpdateState,
} from './auto-update';

const homebrewChannelPackageId = rootAppInfo.id;
const autostartActivityName = `${homebrewChannelPackageId}.service.autostart`;
const autoUpdateActivityName = `${homebrewChannelPackageId}.service.autoUpdate`;
const autoUpdateConfigPath = '/var/lib/webosbrew/auto-update.json';
const autoUpdateStatePath = '/var/lib/webosbrew/auto-update-state.json';
const startDevmode = '/media/cryptofs/apps/usr/palm/services/com.palmdts.devmode.service/start-devmode.sh';
const homebrewBaseDir = ((): string | null => {
  try {
    return path.resolve(__dirname, '../../../../');
  } catch (err) {
    console.warn('getting homebrewBaseDir failed:', err);
    return null;
  }
})();

const nodeVersion = (() => {
  try {
    // Just in case there's a build/pre-release suffix.
    const core = process.versions.node.split(/[-+]/, 1)[0] as string;
    const [major, minor = 0, patch = 0] = core.split('.').map((x) => parseInt(x, 10));
    return { major, minor, patch };
  } catch (err) {
    console.warn('getting nodeVersion failed:', err);
    return { major: 0, minor: 0, patch: 0 };
  }
})();

// Maps internal setting field name with filesystem flag name.
const availableFlags = {
  telnetDisabled: 'webosbrew_telnet_disabled',
  failsafe: 'webosbrew_failsafe',
  sshdEnabled: 'webosbrew_sshd_enabled',
  blockUpdates: 'webosbrew_block_updates',
} as const;
type FlagName = keyof typeof availableFlags;
type FlagFileName = (typeof availableFlags)[FlagName];

const runningAsRoot: boolean = (() => {
  if (typeof process.getuid === 'undefined') {
    throw new Error('process.getuid() is missing');
  }
  return process.getuid() === 0;
})();

function assertNodeError(error: unknown): asserts error is NodeJS.ErrnoException {
  if (!(error instanceof Error)) {
    throw error;
  }
}

function asyncCall<T extends Record<string, any>>(srv: Service, uri: string, args: Record<string, any>): Promise<T> {
  return new Promise((resolve, reject) => {
    srv.call(uri, args, ({ payload }) => {
      if (payload['returnValue']) {
        resolve(payload as T);
        return;
      }

      if ('errorText' in payload) {
        reject(new Error(`Luna Error: ${payload['errorText']}`));
      } else {
        reject(new Error(`Luna Error: ${JSON.stringify(payload, null, 2)}`));
      }
    });
  });
}

function createToast(message: string, service: Service, extras: Record<string, any> = {}): Promise<Record<string, any>> {
  console.info(`[toast] ${message}`);
  return asyncCall(service, 'luna://com.webos.notification/createToast', {
    sourceId: homebrewChannelPackageId,
    message,
    ...extras,
  });
}

/**
 * Check whether a path is a valid file
 */
async function isFile(targetPath: string): Promise<boolean> {
  try {
    return (await asyncStat(targetPath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Check whether a path exists
 */
function exists(targetPath: string): Promise<boolean> {
  return asyncStat(targetPath).then(
    () => true,
    () => false,
  );
}

/**
 * Copies a file
 */
async function copyScript(sourcePath: string, targetPath: string): Promise<void> {
  if (!(await isFile(sourcePath))) {
    throw new Error(`${sourcePath} is not a file`);
  }

  await asyncPipeline(fs.createReadStream(sourcePath), fs.createWriteStream(targetPath));
  await asyncChmod(targetPath, 0o755);
}

/**
 * Generates local file checksum.
 */
async function hashFile(filePath: string, algorithm: string): Promise<string> {
  const download = fs.createReadStream(filePath);
  const hash = createHash(algorithm, { encoding: 'hex' });
  await asyncPipeline(download, hash);
  hash.end();
  const ret: unknown = hash.read();

  if (typeof ret !== 'string') {
    throw new Error('reading result of hash failed');
  }

  return ret;
}

/**
 * Hashes a string with specified algorithm.
 *
 * Input should be UTF-8.
 */
function hashString(data: string, algorithm: string): string {
  return createHash(algorithm).update(data, 'utf-8').digest('hex');
}

/**
 * Elevates a package by name.
 */
async function elevateService(pkg: string): Promise<boolean> {
  if (!runningAsRoot) {
    console.error('Trying to elevate service without running as root. Skipping.');
    return false;
  }

  console.info('Elevating service...');
  await asyncExecFile(path.join(__dirname, 'elevate-service'), [pkg]);
  return true;
}

/**
 * Returns the file path for a flag.
 */
function flagFilePath(flagFile: FlagFileName): string {
  return `/var/luna/preferences/${flagFile}`;
}

/**
 * Returns whether a flag is set or not.
 */
async function flagFileRead(flagFile: FlagFileName): Promise<boolean> {
  return exists(flagFilePath(flagFile));
}

/**
 * Sets the value of a flag.
 */
async function flagFileSet(flagFile: FlagFileName, enabled: boolean): Promise<boolean> {
  if (enabled) {
    // The file content is ignored, file presence is what matters. Writing '1' acts as a hint.
    await asyncWriteFile(flagFilePath(flagFile), '1');
  } else {
    try {
      await asyncUnlink(flagFilePath(flagFile));
    } catch (err: unknown) {
      assertNodeError(err);
      // Already deleted is not a fatal error.
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return flagFileRead(flagFile);
}

/**
 * Package info
 */
async function packageInfo(filePath: string): Promise<Record<string, string>> {
  const control = await asyncExecFile('sh', ['-c', `ar -p ${filePath} control.tar.gz | tar zxO`], { encoding: 'utf8' });

  const resp = Object.fromEntries(
    control
      .split('\n')
      .filter((m) => m.length)
      .map((p) => [p.slice(0, p.indexOf(': ')), p.slice(p.indexOf(': ') + 2)]),
  );
  if (!resp['Package']) {
    throw new Error(`Invalid package info: ${JSON.stringify(resp)}`);
  }
  return resp;
}

function isRecord(obj: unknown): obj is Record<string, any> {
  return typeof obj === 'object' && !Array.isArray(obj);
}

/**
 * Performs appInstallService/dev/install request.
 */
async function installPackage(filePath: string, service: Service): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = service.subscribe('luna://com.webos.appInstallService/dev/install', {
      id: 'testing',
      ipkUrl: filePath,
      subscribe: true,
    });

    req.on('response', (res: Message): void => {
      console.info('appInstallService response:', res.payload);

      if (res.payload['returnValue'] === false) {
        reject(new Error(`${res.payload['errorCode']}: ${res.payload['errorText']}`));
        req.cancel();
        return;
      }

      if (isRecord(res.payload['details']) && res.payload['details']['errorCode'] !== undefined) {
        reject(new Error(`${res.payload['details']['errorCode']}: ${res.payload['details']['reason']}`));
        req.cancel();
        return;
      }

      if (res.payload['statusValue'] === 30) {
        const details: unknown = res.payload['details'];
        if (!isRecord(details)) {
          reject(new Error('"details" in response is not an object'));
        } else if (typeof details['packageId'] !== 'string') {
          reject(new Error('"details.payloadId" in response is not a string'));
        } else {
          resolve(details['packageId']);
        }
        req.cancel();
      }
    });

    req.on('cancel', (msg: Message): void => {
      if (isRecord(msg.payload) && 'errorText' in msg.payload) {
        const errorText: unknown = msg.payload['errorText'];
        reject(new Error(typeof errorText === 'string' ? errorText : 'errorText is not a string'));
      } else {
        reject(new Error('cancelled'));
      }
    });
  });
}

async function removePackage(packageId: string, service: Service): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = service.subscribe('luna://com.webos.appInstallService/dev/remove', {
      id: packageId,
      subscribe: true,
    });

    req.on('response', (res: Message) => {
      console.info('appInstallService remove response:', res);

      if (res.payload['returnValue'] === false) {
        reject(new Error(`${res.payload['errorCode']}: ${res.payload['errorText']}`));
        req.cancel();
        return;
      }

      if (isRecord(res.payload['details']) && res.payload['details']['errorCode'] !== undefined) {
        reject(new Error(`${res.payload['details']['errorCode']}: ${res.payload['details']['reason']}`));
        req.cancel();
        return;
      }

      if (res.payload['statusValue'] === 25) {
        const details: unknown = res.payload['details'];
        if (!isRecord(details)) {
          reject(new Error('"details" in response is not an object'));
        } else if (typeof details['reason'] !== 'string') {
          reject(new Error('"details.reason" in response is not a string'));
        } else {
          reject(new Error(details['reason']));
        }
        req.cancel();
        return;
      }

      if (res.payload['statusValue'] === 31) {
        resolve();
        req.cancel();
      }
    });

    req.on('cancel', (msg: Message) => {
      if (isRecord(msg.payload) && 'errorText' in msg.payload) {
        const errorText: unknown = msg.payload['errorText'];
        reject(new Error(typeof errorText === 'string' ? errorText : 'errorText is not a string'));
      } else {
        reject(new Error('cancelled'));
      }
    });
  });
}

/**
 * Register activity to call /autostart on boot
 */
function registerActivity(service: Service): Promise<Record<string, any>> {
  const activity = {
    name: autostartActivityName,
    description: 'Start Homebrew Channel service on boot',
    type: {
      foreground: true,
      persist: true,
      continuous: true,
      explicit: true,
    },
    trigger: {
      method: 'luna://com.webos.bootManager/getBootStatus',
      params: {
        subscribe: true,
      },
      where: {
        prop: ['signals', 'core-boot-done'],
        op: '=',
        val: true,
      },
    },
    callback: {
      method: 'luna://org.webosbrew.hbchannel.service/autostart',
    },
  };

  const spec = {
    activity,
    start: true,
    replace: true,
  };

  return asyncCall(service, 'luna://com.palm.activitymanager/create', spec);
}

async function pauseActivity(service: Service, activityName: string = autostartActivityName) {
  await asyncCall(service, 'luna://com.palm.activitymanager/pause', { activityName });
}

/**
 * Registers a persistent periodic background activity to run /checkUpdates.
 */
function registerAutoUpdateActivity(service: Service, interval: string): Promise<Record<string, any>> {
  const activity = {
    name: autoUpdateActivityName,
    description: 'Periodically check and install Homebrew Channel app updates when idle',
    type: {
      background: true,
      persist: true,
      explicit: true,
    },
    schedule: {
      interval,
    },
    requirements: {
      internet: true,
    },
    callback: {
      method: `luna://${serviceInfo.id}/checkUpdates`,
      params: {
        background: true,
      },
    },
  };

  return asyncCall(service, 'luna://com.palm.activitymanager/create', {
    activity,
    start: true,
    replace: true,
  });
}

async function cancelAutoUpdateActivity(service: Service): Promise<void> {
  try {
    await asyncCall(service, 'luna://com.palm.activitymanager/cancel', { activityName: autoUpdateActivityName });
  } catch (err: unknown) {
    console.warn('failed to cancel auto-update activity (may not exist):', err);
  }
}

async function adoptActivity(service: Service, activityId: number): Promise<void> {
  try {
    await asyncCall(service, 'luna://com.palm.activitymanager/adopt', { activityId, wait: true });
  } catch (err: unknown) {
    console.warn('failed to adopt activity:', err);
  }
}

async function completeActivity(service: Service, activityId: number, restart: boolean): Promise<void> {
  try {
    await asyncCall(service, 'luna://com.palm.activitymanager/complete', { activityId, restart });
  } catch (err: unknown) {
    console.warn('failed to complete activity:', err);
  }
}

function simpleTryRespond(runner: (message: Message) => Promise<void>) {
  return (message: Message): void => {
    runner(message)
      .then((): void => {
        message.respond(makeSuccess());
      })
      .catch((err: unknown): void => {
        assertNodeError(err);
        message.respond(makeError(err.message));
      })
      .finally(() => {
        message.cancel({});
      });
  };
}

/**
 * Thin wrapper that responds with a successful message or an error in case of a JS exception.
 */
function tryRespond<T extends Record<string, any>>(runner: (message: Message) => Promise<T>) {
  return (message: Message): void => {
    runner(message)
      .then((reply?: T): void => {
        message.respond(makeSuccess(reply));
      })
      .catch((err: unknown): void => {
        assertNodeError(err);
        message.respond(makeError(err.message));
      })
      .finally(() => {
        message.cancel({});
      });
  };
}

function runService(): void {
  const fakeAM = new FakeActivityManager();
  const service = new Service(serviceInfo.id, fakeAM.cast());
  const serviceRemote = new ServiceRemote();

  // legacy webOS (pre-ACG) used two luna buses: private and public.
  // by default, public handle is used for outbound calls.
  // AM inherits bus from requests and attempts to call trigger on public bus,
  // which does not work for our case
  if (runningAsRoot && service.privateHandle) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    service.sendingHandle = service.privateHandle;
  }

  function getInstallerService(): Service {
    if (runningAsRoot) {
      return service;
    }
    return serviceRemote as Service;
  }

  interface AppInfo {
    id: string;
    title: string;
    type: string;
    folderPath: string;
    version?: string;
  }
  interface AppsList {
    apps: AppInfo[];
  }
  async function listInstalledApps(): Promise<AppInfo[]> {
    const appList = await asyncCall<AppsList>(getInstallerService(), 'luna://com.webos.applicationManager/dev/listApps', {});
    return Array.isArray(appList.apps) ? appList.apps : [];
  }
  async function getAppInfo(appId: string): Promise<AppInfo> {
    const apps = await listInstalledApps();
    const appInfo = apps.find((app) => app.id === appId);
    if (!appInfo) throw new Error(`Invalid appId, or unsupported application type: ${appId}`);
    return appInfo;
  }

  interface DownloadInstallOptions {
    ipkUrl: string;
    ipkHash: string;
    id?: string;
    verifyPackageId?: boolean;
    onStatus?: (status: { statusText: string; progress?: number }) => void;
    showInstallToast?: boolean;
  }
  interface DownloadInstallResult {
    installedPackageId: string;
    selfUpdating: boolean;
  }
  async function downloadAndInstallPackage(opts: DownloadInstallOptions): Promise<DownloadInstallResult> {
    const targetPath = `/tmp/.hbchannel-incoming-${Date.now()}-${Math.floor(Math.random() * 10000)}.ipk`;
    let handedOffToSelfUpdate = false;

    try {
      // Download
      opts.onStatus?.({ statusText: 'Downloading…' });
      const res = await fetchWrapper(opts.ipkUrl, { timeout: 120 * 1000 });
      if (!res.ok) {
        throw new Error(res.statusText);
      }
      const progressReporter = progress({
        length: parseInt(res.headers.get('content-length') ?? '0', 10),
        time: 300 /* ms */,
      });
      progressReporter.on('progress', (p) => {
        opts.onStatus?.({ statusText: 'Downloading…', progress: p.percentage });
      });
      const targetFile = fs.createWriteStream(targetPath);
      await asyncPipeline(res.body, progressReporter, targetFile);

      // Checksum (case-insensitive hex comparison)
      opts.onStatus?.({ statusText: 'Verifying…' });
      const checksum = (await hashFile(targetPath, 'sha256')).toLowerCase();
      const expectedHash = opts.ipkHash.trim().toLowerCase();
      if (checksum !== expectedHash) {
        throw new Error(`Invalid file checksum (${expectedHash} expected, got ${checksum})`);
      }

      let pkginfo: Record<string, string | undefined> = { Package: opts.id };

      try {
        pkginfo = await packageInfo(targetPath);
      } catch (err: unknown) {
        assertNodeError(err);
        if (opts.verifyPackageId) {
          throw new Error(`Package info verification failed: ${err.message}`);
        }
        if (opts.showInstallToast !== false) {
          await createToast(`Package info fetch failed: ${err.message}`, service);
        }
      }

      if (opts.verifyPackageId && opts.id && pkginfo['Package'] !== opts.id) {
        throw new Error(`Package ID mismatch: expected ${opts.id}, got ${pkginfo['Package'] ?? 'unknown'}`);
      }

      // If we are running as root we likely want to retain root
      // execution/private bus permissions. During package install running app
      // and its services (since webOS 4.x) are killed using SIGKILL (9) signal.
      // In order to retain some part of our service still running as root
      // during upgrade we fork off our process and do self-update installation
      // in there. After a successful install we re-elevate the service and exit.
      // Exiting cleanly is an important part, since forked process retains open
      // luna bus socket, and thus a new service will not be able to launch
      // until we do that.
      //
      // If re-elevation fails for some reason the service should still be
      // re-elevated on reboot on devices with persistent autostart hooks (since
      // we launch elevate-service in startup.sh script)
      if (runningAsRoot && isRecord(pkginfo) && pkginfo['Package'] === homebrewChannelPackageId) {
        opts.onStatus?.({ statusText: 'Self-update…' });
        await createToast('Performing self-update...', service);

        handedOffToSelfUpdate = true;
        child_process.fork(__filename, ['self-update', targetPath]);
        setTimeout(() => process.exit(0), 1000);
        return { installedPackageId: homebrewChannelPackageId, selfUpdating: true };
      }

      // Install
      opts.onStatus?.({ statusText: 'Installing…' });
      const installedPackageId = await installPackage(targetPath, getInstallerService());

      if (opts.showInstallToast !== false) {
        try {
          const appInfo = await getAppInfo(installedPackageId);
          await createToast(`Application installed: ${appInfo.title}`, service);
        } catch (err: unknown) {
          console.warn('appinfo fetch failed:', err);
          await createToast(`Application installed: ${installedPackageId}`, service);
        }
      }

      return { installedPackageId, selfUpdating: false };
    } finally {
      if (!handedOffToSelfUpdate) {
        await asyncUnlink(targetPath).catch(() => undefined);
      }
    }
  }

  /**
   * Installs the requested ipk from a URL.
   */
  interface InstallPayload {
    ipkUrl: string;
    ipkHash: string;
    id?: string;
  }
  service.register(
    'install',
    tryRespond(async (message: Message) => {
      const payload = message.payload as InstallPayload;
      const result = await downloadAndInstallPackage({
        ipkUrl: payload.ipkUrl,
        ipkHash: payload.ipkHash,
        ...(payload.id !== undefined ? { id: payload.id } : {}),
        onStatus: (status) => {
          message.respond(status);
        },
        showInstallToast: true,
      });

      if (result.selfUpdating) {
        return { statusText: 'Self-update' };
      }

      return { statusText: 'Finished.', finished: true };
    }),
    () => {
      // TODO: support cancellation.
    },
  );

  /**
   * Removes existing package.
   */
  interface UninstallPayload {
    id: string;
  }
  service.register(
    'uninstall',
    tryRespond(async (message: Message) => {
      if (!('id' in message.payload)) {
        throw new Error('missing "id"');
      } else if (typeof message.payload['id'] !== 'string') {
        throw new Error('"id" is not a string');
      }

      const payload = message.payload as UninstallPayload;
      await removePackage(payload.id, getInstallerService());
      return { statusText: 'Finished.' };
    }),
  );

  /**
   * Returns the current value of all available flags, plus whether we're running as root.
   */
  service.register(
    'getConfiguration',
    tryRespond(async () => {
      const futureFlags = Object.entries(availableFlags).map(
        async ([flag, flagFile]) => [flag, await flagFileRead(flagFile)] as [FlagName, boolean],
      );
      const flags = Object.fromEntries(await Promise.all(futureFlags));
      return {
        root: runningAsRoot,
        homebrewBaseDir,
        ...flags,
      };
    }),
  );

  /**
   * Sets any of the available flags.
   */
  type SetConfigurationPayload = Record<string, boolean>;
  service.register(
    'setConfiguration',
    tryRespond(async (message: Message) => {
      const payload = message.payload as SetConfigurationPayload;
      // TODO: Use destructuring again once it works with type predicates.
      //       See https://github.com/microsoft/TypeScript/issues/41173
      const futureFlagSets = Object.entries(payload)
        .filter((pair: [string, boolean]): pair is [FlagName, boolean] => pair[0] in availableFlags)
        .map(async ([flagName, value]): Promise<[FlagName, boolean]> => [flagName, await flagFileSet(availableFlags[flagName], value)]);
      const flags = Object.fromEntries(await Promise.all(futureFlagSets));
      if (typeof payload['blockUpdates'] === 'boolean') {
        try {
          await asyncCall(service, 'luna://com.webos.settingsservice/setSystemSettings', {
            category: 'support',
            settings: { softwareUpdateEnable: !payload['blockUpdates'] },
          });
        } catch (err: unknown) {
          console.warn('Failed to set support.softwareUpdateEnable:', err);
        }
      }
      return flags;
    }),
  );

  /**
   * Invokes a platform reboot.
   */
  service.register(
    'reboot',
    simpleTryRespond(async (_message: Message) => {
      try {
        await asyncCall(service, 'luna://com.webos.service.tvpower/power/reboot', { reason: 'cpuCommand' });
      } catch (err) {
        console.warn('failed to reboot using tvpower call:', err);
        await asyncExecFile('reboot');
      }
    }),
  );

  /**
   * Returns whether the service is running as root.
   */
  service.register('checkRoot', (message: Message) => message.respond({ returnValue: runningAsRoot }));

  /**
   * Check for startup script updates
   */
  service.register(
    'updateStartupScript',
    tryRespond(async () => {
      if (!runningAsRoot) {
        return { returnValue: true, statusText: 'Not running as root.' };
      }

      let messages = [];

      try {
        const bundledStartup = path.join(__dirname, 'startup.sh');
        const bundledJumpstart = path.join(__dirname, 'jumpstart.sh');

        const webosbrewStartup = '/var/lib/webosbrew/startup.sh';

        const bundledStartupChecksum = await hashFile(bundledStartup, 'sha256');
        const bundledJumpstartChecksum = await hashFile(bundledJumpstart, 'sha256');

        const updatableChecksums = [
          'c5e69325c5327cff3643b87fd9c4c905e06b600304eae820361dcb41ff52db92',
          'bcbe9f8cea451c40190334ee4819427b316c0dba889b502049fb99f7a4807c6b',
          '15bd94b71c652b5d64ff79f2a88f965f9a61992ed3ce064617323d6a950d5d49',
          '5caab3681cdd52cc9b59136a180cd0a1ffb98ec39bf571c38c0a4eb528ce13fb',
          'befe927c6f62b87545aaefb4b2648a227b22695fa0f78a228dcacf1fbba11aeb',
          'd914b3b444433bf49ff83c3c0ae0b729cf7544c074e72c23ec24e5f86aaaf4ac',
          '6215795aed50c11bb7be716cf66326f3657a129143b5edc1b635dab8b8d2fc9f',
          'e04a3d61098c6f74d466da6fb457a52fb61a9cc86869059ae32b13bf43cd9d10',
          'c8b5093eca9a78ef70b2742f60ab7b1a04e7c9331359f234bd40a0065238815b',
          '4d9e140a3c1fc9608c6de08df205d6e333e951cff91c64d512081b0b2e1b4b10',
        ];

        // RootMyTV v2
        if (await isFile(webosbrewStartup)) {
          const localChecksum = await hashFile(webosbrewStartup, 'sha256');
          if (localChecksum !== bundledStartupChecksum) {
            if (updatableChecksums.includes(localChecksum)) {
              await copyScript(bundledStartup, webosbrewStartup);
              messages.push(`${webosbrewStartup} updated!`);
            } else {
              // Show notification about mismatched startup script
              messages.push(`${webosbrewStartup} has been manually modified!`);
            }
          }

          // Check for checksum of start-devmode.sh based on
          // https://gist.githubusercontent.com/stek29/761232c6f7e1ffbc36b98da2a3a0f4d9/raw/f56660ab3f293d8a53de664ac66d0503d398baf3/install.sh
          // and reinstall clean jumpstart.sh...
          if (
            (await isFile(startDevmode)) &&
            (await hashFile(startDevmode, 'sha256')) === '98bf599e3787cc4de949d2e7831308379b8f93a6deacf93887aeed15d5a0317e'
          ) {
            await copyScript(bundledJumpstart, startDevmode);
            messages.push(`${startDevmode} updated!`);
          }
        }

        // RootMyTV v1
        if (await isFile(startDevmode)) {
          // Warn and return empty string on read error
          const startDevmodeContents = (await asyncReadFile(startDevmode, { encoding: 'utf-8' }).catch((err: NodeJS.ErrnoException) => {
            console.warn(`reading ${startDevmode} failed: ${err.toString()}`);
            return '';
          })) as string;

          const localChecksum = hashString(startDevmodeContents, 'sha256');

          if (localChecksum !== bundledStartupChecksum && updatableChecksums.includes(localChecksum)) {
            await copyScript(bundledStartup, startDevmode);
            messages.push(`${startDevmode} updated!`);
          } else if (localChecksum !== bundledJumpstartChecksum && startDevmodeContents.includes('org.webosbrew')) {
            // Show notification about mismatched startup script if contains
            // org.webosbrew string (which is not used on jumpstart.sh nor
            // official start-devmode.sh)
            messages.push(`${startDevmode} has been manually modified!`);
          }
        }
      } catch (err: unknown) {
        assertNodeError(err);
        console.log(`Startup script update failed: ${err.stack}`);
        messages = ['Startup script update failed!', ...messages, `Error: ${err.toString()}`];
        await createToast(messages.join('<br/>'), service);
        return { returnValue: false, statusText: 'Startup script update failed.', stack: err.stack, messages };
      }

      if (messages.length) {
        await createToast(messages.join('<br/>'), service);
        return { returnValue: true, statusText: 'Update succeeded', messages };
      }

      return { returnValue: true, statusText: 'Nothing changed', messages };
    }),
  );

  /**
   * Roughly replicates com.webos.applicationManager/getAppInfo request in an
   * environment-independent way (non-root vs root).
   */
  interface GetAppInfoPayload {
    id: string;
  }
  service.register(
    'getAppInfo',
    tryRespond(async (message: Message) => {
      const payload = message.payload as GetAppInfoPayload;
      const appId: string = payload.id;
      if (!appId) throw new Error('missing `id` string field');
      const appInfo = await getAppInfo(appId);
      return { appId, appInfo };
    }),
  );

  /**
   * Executes a shell command and responds with exit code, stdout and stderr.
   */
  interface ExecPayload {
    command: string;
  }
  service.register('exec', (message: Message) => {
    if (!('command' in message.payload)) {
      message.respond(makeError('missing "command"'));
      return;
    } else if (typeof message.payload['command'] !== 'string') {
      message.respond(makeError('"command" is not a string'));
      return;
    }

    const payload = message.payload as ExecPayload;

    function commonResponse(error: child_process.ExecException | null, stdout: Buffer, stderr: Buffer) {
      const response = {
        stdoutString: stdout.toString(),
        stdoutBytes: stdout.toString('base64'),
        stderrString: stderr.toString(),
        stderrBytes: stderr.toString('base64'),
      };
      if (error !== null) {
        message.respond(makeError(error.message, response));
      } else {
        message.respond(makeSuccess(response));
      }
    }

    if (nodeVersion.major !== 0 && nodeVersion.minor >= 12) {
      child_process.exec(payload.command, { encoding: 'buffer' }, commonResponse);
    } else {
      /* Node.js v0.10.x doesn't provide callback with Buffers, so fake it */
      child_process.exec(
        payload.command,
        { encoding: 'binary' },
        (error: child_process.ExecException | null, stdout: string, stderr: string) => {
          commonResponse(error, Buffer.from(stdout, 'binary'), Buffer.from(stderr, 'binary'));
        },
      );
    }
  });

  /**
   * Spawns a shell command and streams stdout & stderr bytes.
   */
  service.register('spawn', (message) => {
    if (!('command' in message.payload)) {
      message.respond(makeError('missing "command"'));
      return;
    } else if (typeof message.payload['command'] !== 'string') {
      message.respond(makeError('"command" is not a string'));
      return;
    }

    const payload = message.payload as ExecPayload;
    const respond = (event: string, args: Record<string, any>) => message.respond({ event, ...args });
    const proc = child_process.spawn('/bin/sh', ['-c', '--', payload.command]);
    proc.stdout.on(
      'data',
      (data: Buffer): void =>
        void respond('stdoutData', {
          stdoutString: data.toString(),
          stdoutBytes: data.toString('base64'),
        }),
    );
    proc.stderr.on(
      'data',
      (data: Buffer): void =>
        void respond('stderrData', {
          stderrString: data.toString(),
          stderrBytes: data.toString('base64'),
        }),
    );
    proc.on('close', (closeCode): void => void respond('close', { closeCode }));
    proc.on('exit', (exitCode): void => void respond('exit', { exitCode }));
  });

  service.register(
    'registerActivity',
    tryRespond((_message: Message) => registerActivity(service)),
  );

  service.register(
    'autostart',
    tryRespond(async (message: Message) => {
      const calledByActivityManager = /^com\.(?:palm|webos)(?:\.service)?\.activitymanager$/.test(
        (message.ls2Message as { senderServiceName: () => string }).senderServiceName(),
      );
      // legacy ActivityManager does not expire/satisfy activity after invoking the callback
      // to prevent the service from restarting over and over, manually pause the activity
      // it's done without await to avoid slowing down autostart
      if (calledByActivityManager) {
        pauseActivity(service).catch((payload) => {
          // /pause will complain on modern webOS about invalid activity state transition
          // it's safe to ignore, activity is still persisted in db
          console.warn('failed to pause autostart activity', payload);
        });
      }
      if (!runningAsRoot) {
        return { message: 'Not running as root.', returnValue: true };
      }
      if (await exists('/tmp/webosbrew_startup')) {
        if (!calledByActivityManager) {
          try {
            const autoUpdateConfig = await readAutoUpdateConfig(autoUpdateConfigPath);
            if (autoUpdateConfig.enabled) {
              await registerAutoUpdateActivity(service, autoUpdateConfig.interval);
            }
          } catch (e) {
            console.warn('failed to sync auto-update activity', e);
          }
        }
        return { message: 'Startup script already executed.', returnValue: true };
      }
      // Copy startup.sh if doesn't exist
      if (!(await exists('/var/lib/webosbrew/startup.sh'))) {
        try {
          await asyncMkdir('/var/lib/webosbrew/', 0o755);
        } catch {
          // Ignore
        }
        await copyScript(path.join(__dirname, 'startup.sh'), '/var/lib/webosbrew/startup.sh');
      }
      // Make startup.sh executable
      await asyncChmod('/var/lib/webosbrew/startup.sh', 0o755);

      child_process.spawn('/bin/sh', ['-c', '/var/lib/webosbrew/startup.sh'], {
        cwd: '/home/root',
        env: {
          LD_PRELOAD: '',
          SKIP_ELEVATION: 'true',
          SERVICE_DIR: __dirname,
        },
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });

      // frontend calls /autostart on launch
      if (!calledByActivityManager) {
        try {
          await registerActivity(service);
        } catch (e) {
          console.warn('failed to register activity', e);
        }
      }

      try {
        const autoUpdateConfig = await readAutoUpdateConfig(autoUpdateConfigPath);
        if (autoUpdateConfig.enabled) {
          await registerAutoUpdateActivity(service, autoUpdateConfig.interval);
        }
      } catch (e) {
        console.warn('failed to sync auto-update activity', e);
      }

      return { returnValue: true };
    }),
  );

  /**
   * Elevates the service specified by "id".
   */
  interface ElevateServicePayload {
    id: string;
  }
  service.register(
    'elevateService',
    simpleTryRespond(async (message: Message) => {
      if (!('id' in message.payload)) {
        throw new Error('missing "id"');
      } else if (typeof message.payload['id'] !== 'string') {
        throw new Error('"id" is not a string');
      } else if (message.payload['id'] === '') {
        throw new Error('"id" is empty');
      }

      if (!runningAsRoot) {
        throw new Error('not running as root');
      }

      const payload = message.payload as ElevateServicePayload;

      const status = await elevateService(payload.id);

      if (!status) {
        throw new Error('elevateService() failed');
      }
    }),
  );

  async function getForegroundAppId(): Promise<string | null> {
    try {
      const res = await asyncCall<Record<string, unknown>>(service, 'luna://com.webos.applicationManager/getForegroundAppInfo', {});
      return typeof res['appId'] === 'string' && res['appId'] ? res['appId'] : null;
    } catch (err: unknown) {
      console.warn('getForegroundAppInfo failed:', err);
      return null;
    }
  }

  async function isVideoOutputActive(): Promise<boolean> {
    const endpoints = ['luna://com.webos.service.videooutput/getStatus', 'luna://com.webos.service.avoutput/video/getStatus'];
    for (let i = 0; i < endpoints.length; i += 1) {
      const uri = endpoints[i] as string;
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await asyncCall<Record<string, unknown>>(service, uri, {});
        const videoList = res['video'];
        if (Array.isArray(videoList)) {
          return videoList.some((entry: unknown) => isRecord(entry) && entry['connected'] === true);
        }
        return false;
      } catch (err: unknown) {
        console.warn(`${uri} failed:`, err);
      }
    }
    return false;
  }

  /**
   * Returns the current background auto-update configuration and summary state.
   */
  service.register(
    'getAutoUpdateConfig',
    tryRespond(async () => {
      const config = runningAsRoot ? await readAutoUpdateConfig(autoUpdateConfigPath) : createDefaultConfig();
      const state = runningAsRoot ? await readAutoUpdateState(autoUpdateStatePath) : createDefaultState();
      return {
        root: runningAsRoot,
        config,
        state: {
          lastCheckAt: state.lastCheckAt,
          lastRunStatus: state.lastRunStatus,
          failureCount: Object.keys(state.failures).length,
        },
      };
    }),
  );

  /**
   * Updates background auto-update configuration (enabled, interval, repositories, pinnedApps, pinApp, notify)
   * and synchronizes the persistent ActivityManager schedule.
   */
  service.register(
    'setAutoUpdateConfig',
    tryRespond(async (message: Message) => {
      if (!runningAsRoot) {
        throw new Error('not running as root');
      }
      const patch = (isRecord(message.payload) ? message.payload : {}) as AutoUpdateConfigPatch;
      const current = await readAutoUpdateConfig(autoUpdateConfigPath);
      const next = applyConfigPatch(current, patch);
      await writeAutoUpdateConfig(autoUpdateConfigPath, next);

      if (next.enabled) {
        await registerAutoUpdateActivity(service, next.interval);
      } else {
        await cancelAutoUpdateActivity(service);
      }

      return { config: next };
    }),
  );

  let autoUpdateRunning = false;

  interface CheckUpdatesPayload {
    dryRun?: boolean;
    force?: boolean;
    background?: boolean;
    $activity?: {
      activityId?: number;
    };
  }
  /**
   * Checks configured repositories for installed app updates and installs eligible updates
   * sequentially when the TV is idle.
   */
  service.register(
    'checkUpdates',
    tryRespond(async (message: Message) => {
      const payload = (isRecord(message.payload) ? message.payload : {}) as CheckUpdatesPayload;
      const dryRun = Boolean(payload.dryRun);
      const force = Boolean(payload.force);
      const background = Boolean(payload.background);
      const activityId =
        isRecord(payload.$activity) && typeof payload.$activity.activityId === 'number' ? payload.$activity.activityId : null;

      if (activityId !== null) {
        await adoptActivity(service, activityId);
      }

      let shouldRestartActivity = false;
      let acquiredRunLock = false;

      try {
        const config = runningAsRoot ? await readAutoUpdateConfig(autoUpdateConfigPath) : createDefaultConfig();
        shouldRestartActivity = runningAsRoot && config.enabled;

        if (autoUpdateRunning) {
          return { skipped: true, reason: 'already-running' };
        }

        if (background && (!runningAsRoot || !config.enabled)) {
          if (runningAsRoot && !config.enabled) {
            await cancelAutoUpdateActivity(service);
          }
          return { skipped: true, reason: !runningAsRoot ? 'not-root' : 'disabled' };
        }

        if (!runningAsRoot && !dryRun) {
          throw new Error('not running as root');
        }

        autoUpdateRunning = true;
        acquiredRunLock = true;
        const now = Date.now();
        const state = runningAsRoot ? await readAutoUpdateState(autoUpdateStatePath) : createDefaultState();

        if (!force && !dryRun && (await isVideoOutputActive())) {
          state.lastCheckAt = now;
          state.lastRunStatus = 'deferred:video-active';
          if (runningAsRoot) {
            await writeAutoUpdateState(autoUpdateStatePath, state);
          }
          return { deferred: 'video-active', updated: [] };
        }

        const foregroundAppId = force ? null : await getForegroundAppId();
        const installedApps = await listInstalledApps();

        const allPackages: CatalogPackage[] = [];
        const repoErrors: { repository: string; error: string }[] = [];

        pruneRepoCache(state, config.repositories);

        for (let i = 0; i < config.repositories.length; i += 1) {
          const repoUrl = config.repositories[i] as string;
          const prevCache = state.repos[repoUrl];
          try {
            // eslint-disable-next-line no-await-in-loop
            const nextCache = await fetchCatalogWithCache(repoUrl, prevCache, fetchWrapper, now);
            state.repos[repoUrl] = nextCache;
            allPackages.push(...nextCache.packages);
          } catch (err: unknown) {
            assertNodeError(err);
            console.warn(`auto-update repo fetch failed (${repoUrl}):`, err.message);
            repoErrors.push({ repository: repoUrl, error: err.message });
            if (prevCache) {
              allPackages.push(...prevCache.packages);
            }
          }
        }

        const plan = planUpdates(installedApps, allPackages, config, state, now, foregroundAppId, homebrewChannelPackageId);

        if (dryRun) {
          state.lastCheckAt = now;
          state.lastRunStatus = `dry-run:${plan.toInstall.length}`;
          if (runningAsRoot) {
            await writeAutoUpdateState(autoUpdateStatePath, state);
          }
          return {
            dryRun: true,
            planned: plan.toInstall.map((u) => ({
              id: u.id,
              title: u.title,
              from: u.installedVersion,
              to: u.remoteVersion,
            })),
            skippedPinned: plan.skippedPinned,
            skippedForeground: plan.skippedForeground,
            skippedBackoff: plan.skippedBackoff,
            repoErrors,
          };
        }

        const updated: { id: string; title: string; from: string; to: string }[] = [];
        const failed: { id: string; error: string }[] = [];
        let selfUpdating = false;

        for (let i = 0; i < plan.toInstall.length; i += 1) {
          const item = plan.toInstall[i] as (typeof plan.toInstall)[number];
          try {
            // Re-check foreground right before each install so we don't kill a newly launched app.
            if (!force) {
              // eslint-disable-next-line no-await-in-loop
              const currentFg = await getForegroundAppId();
              if (currentFg && currentFg === item.id) {
                plan.skippedForeground.push(item.id);
                // eslint-disable-next-line no-continue
                continue;
              }
            }

            // eslint-disable-next-line no-await-in-loop
            const download = await resolvePackageDownload(item.pkg, fetchWrapper);

            // Persist all prior updates/cache/failures before self-update, because
            // appInstallService SIGKILLs this service process during self-upgrade.
            if (item.id === homebrewChannelPackageId && runningAsRoot) {
              state.lastCheckAt = now;
              state.lastRunStatus = `self-updating:${updated.length}`;
              // eslint-disable-next-line no-await-in-loop
              await writeAutoUpdateState(autoUpdateStatePath, state);
            }

            // eslint-disable-next-line no-await-in-loop
            const installRes = await downloadAndInstallPackage({
              ipkUrl: download.ipkUrl,
              ipkHash: download.ipkHash,
              id: item.id,
              verifyPackageId: true,
              showInstallToast: false,
            });

            clearFailure(state, item.id);
            updated.push({
              id: item.id,
              title: item.title,
              from: item.installedVersion,
              to: item.remoteVersion,
            });

            if (installRes.selfUpdating) {
              selfUpdating = true;
              break;
            }
          } catch (err: unknown) {
            assertNodeError(err);
            console.warn(`auto-update failed for ${item.id}:`, err.message);
            recordFailure(state, item.id, item.remoteVersion, err.message, Date.now());
            failed.push({ id: item.id, error: err.message });
          }
        }

        state.lastCheckAt = now;
        state.lastRunStatus = failed.length > 0 ? `completed-with-errors:${updated.length}/${failed.length}` : `ok:${updated.length}`;
        if (runningAsRoot) {
          await writeAutoUpdateState(autoUpdateStatePath, state);
        }

        if (config.notify && updated.length > 0 && !selfUpdating) {
          const titles = updated.map((u) => u.title).join(', ');
          await createToast(`Auto-updated: ${titles}`, service).catch((err: unknown) => {
            console.warn('auto-update toast failed:', err);
          });
        }

        return {
          checked: allPackages.length,
          updated,
          failed,
          skippedPinned: plan.skippedPinned,
          skippedForeground: plan.skippedForeground,
          skippedBackoff: plan.skippedBackoff,
          repoErrors,
          selfUpdating,
        };
      } finally {
        if (acquiredRunLock) {
          autoUpdateRunning = false;
        }
        if (activityId !== null) {
          await completeActivity(service, activityId, shouldRestartActivity);
        }
      }
    }),
  );
}

if (process.argv[2] === 'self-update') {
  process.on('SIGTERM', () => {
    console.info('sigterm!');
  });

  void (async (): Promise<void> => {
    const service = new ServiceRemote() as Service;
    const packagePath = process.argv[3];
    try {
      if (typeof packagePath !== 'string') {
        throw new Error('missing package path');
      }

      await createToast('Performing self-update (inner)', service);
      const installedPackageId = await installPackage(packagePath, service);
      await createToast('Elevating...', service);
      await elevateService(`${installedPackageId}.service`);
      await createToast('Self-update finished!', service);
      await asyncUnlink(packagePath).catch(() => undefined);
      process.exit(0);
    } catch (err: unknown) {
      console.error(err);
      assertNodeError(err);
      if (typeof packagePath === 'string') {
        await asyncUnlink(packagePath).catch(() => undefined);
      }
      await createToast(`Self-update failed: ${err.message}`, service);
      process.exit(1);
    }
  })();
} else {
  runService();
}
