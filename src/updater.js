'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, exec } = require('child_process');

function defaultExecFile(cmd, args, opts) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                return reject(err);
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function createUpdater({
    config,
    rootDir = path.resolve(__dirname, '..'),
    execFileImpl = defaultExecFile,
    onBeforeRestart = null,
    onExit = null,
    log = console.log,
}) {
    let appVersion = '1.0.0';
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
        if (pkg?.version) appVersion = String(pkg.version);
    } catch (_) {}

    let inProgress = false;
    let cachedVersion = null;
    let lastCheckedAt = 0;

    async function git(args, timeoutMs = 20000) {
        const { stdout } = await execFileImpl('git', args, { cwd: rootDir, timeout: timeoutMs });
        return stdout.trim();
    }

    function hasGitDir() {
        try {
            return fs.existsSync(path.join(rootDir, '.git'));
        } catch (_) {
            return false;
        }
    }

    async function readLocalVersion() {
        const base = {
            appVersion,
            gitAvailable: hasGitDir(),
            branch: config.updateBranch || 'main',
            commit: '',
            shortCommit: '',
            commitMessage: '',
            commitDate: '',
        };
        if (!base.gitAvailable) {
            cachedVersion = base;
            return base;
        }
        try {
            const [commit, shortCommit, branchRaw, commitMessage, commitDate] = await Promise.all([
                git(['rev-parse', 'HEAD'], 5000).catch(() => ''),
                git(['rev-parse', '--short', 'HEAD'], 5000).catch(() => ''),
                git(['rev-parse', '--abbrev-ref', 'HEAD'], 5000).catch(() => ''),
                git(['log', '-1', '--pretty=%s'], 5000).catch(() => ''),
                git(['log', '-1', '--pretty=%cI'], 5000).catch(() => ''),
            ]);
            const branch = (config.updateBranch && config.updateBranch !== 'auto')
                ? config.updateBranch
                : (branchRaw && branchRaw !== 'HEAD' ? branchRaw : 'main');
            cachedVersion = {
                ...base,
                branch,
                commit,
                shortCommit,
                commitMessage,
                commitDate,
            };
            return cachedVersion;
        } catch (_) {
            cachedVersion = base;
            return base;
        }
    }

    function getVersionSync() {
        if (cachedVersion) return cachedVersion;
        // Kick off async population once so heartbeats have gitCommit immediately.
        readLocalVersion().catch(() => {});
        return {
            appVersion,
            gitAvailable: hasGitDir(),
            branch: config.updateBranch || 'main',
            commit: '',
            shortCommit: '',
            commitMessage: '',
            commitDate: '',
        };
    }

    // Prime cache on boot (non-blocking)
    readLocalVersion().catch(() => {});

    async function checkForUpdates() {
        const local = await readLocalVersion();
        lastCheckedAt = Date.now();
        if (!local.gitAvailable) {
            return {
                ok: true,
                supported: false,
                hasUpdate: false,
                upToDate: true,
                status: 'unsupported',
                nodeId: config.nodeId,
                appVersion: local.appVersion,
                branch: local.branch,
                currentCommit: local.shortCommit || '',
                latestCommit: local.shortCommit || '',
                behindCount: 0,
                commits: [],
                checkedAt: lastCheckedAt,
                message: 'Git repository (.git) not found on this node — deploy with git clone to enable remote auto-updates.',
            };
        }

        const remote = config.updateRemote || 'origin';
        const branch = local.branch || 'main';
        try {
            await git(['fetch', '--quiet', remote, branch], 25000);
        } catch (err) {
            return {
                ok: false,
                supported: true,
                hasUpdate: false,
                upToDate: false,
                status: 'fetch_failed',
                nodeId: config.nodeId,
                branch,
                currentCommit: local.shortCommit,
                latestCommit: local.shortCommit,
                behindCount: 0,
                commits: [],
                checkedAt: lastCheckedAt,
                error: (err?.stderr || err?.message || 'git fetch failed').trim().slice(0, 260),
                message: `Could not reach git remote (${remote}/${branch}).`,
            };
        }

        const remoteRef = `${remote}/${branch}`;
        const [remoteSha, shortRemote, behindRaw] = await Promise.all([
            git(['rev-parse', remoteRef], 5000).catch(() => ''),
            git(['rev-parse', '--short', remoteRef], 5000).catch(() => ''),
            git(['rev-list', '--count', `HEAD..${remoteRef}`], 5000).catch(() => '0'),
        ]);
        const behindCount = Math.max(0, parseInt(behindRaw, 10) || 0);
        const hasUpdate = Boolean(remoteSha && local.commit && remoteSha !== local.commit && behindCount > 0);

        if (!hasUpdate) {
            return {
                ok: true,
                supported: true,
                hasUpdate: false,
                upToDate: true,
                status: 'up_to_date',
                nodeId: config.nodeId,
                appVersion: local.appVersion,
                branch,
                currentCommit: local.shortCommit,
                latestCommit: shortRemote || local.shortCommit,
                behindCount: 0,
                commits: [],
                depsChanged: false,
                checkedAt: lastCheckedAt,
                message: `No updates available — already running latest commit (${local.shortCommit || local.appVersion}).`,
            };
        }

        const [logRaw, diffRaw] = await Promise.all([
            git(['log', '--oneline', '-n', '10', `HEAD..${remoteRef}`], 5000).catch(() => ''),
            git(['diff', '--name-only', `HEAD..${remoteRef}`], 5000).catch(() => ''),
        ]);
        const commits = logRaw ? logRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
        const changedFiles = diffRaw ? diffRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
        const depsChanged = changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');

        return {
            ok: true,
            supported: true,
            hasUpdate: true,
            upToDate: false,
            status: 'update_available',
            nodeId: config.nodeId,
            appVersion: local.appVersion,
            branch,
            currentCommit: local.shortCommit,
            latestCommit: shortRemote,
            behindCount,
            commits,
            depsChanged,
            checkedAt: lastCheckedAt,
            message: `Update available: ${behindCount} new commit${behindCount === 1 ? '' : 's'} (${local.shortCommit} → ${shortRemote}).`,
        };
    }

    function scheduleCleanRestart() {
        const delayMs = 700;
        const t = setTimeout(async () => {
            log(`[updater] Flushing all sessions & SQLite stores before restarting ${config.nodeId}...`);
            try {
                if (typeof onBeforeRestart === 'function') {
                    await Promise.race([
                        Promise.resolve(onBeforeRestart()),
                        new Promise((r) => setTimeout(r, 8000)),
                    ]);
                }
            } catch (err) {
                log(`[updater] Graceful stop warning: ${err?.message || err}`);
            }

            if (config.updateRestartCmd) {
                log(`[updater] Running custom restart command: ${config.updateRestartCmd}`);
                exec(config.updateRestartCmd, { cwd: rootDir }, (err) => {
                    if (err) log(`[updater] Restart command error: ${err.message}`);
                });
                return;
            }

            const code = Number.isFinite(Number(config.updateExitCode)) ? Number(config.updateExitCode) : 1;
            log(`[updater] Exiting process (code ${code}) so process supervisor restarts ${config.nodeId} onto new code.`);
            if (typeof onExit === 'function') {
                onExit(code);
            } else {
                process.exit(code);
            }
        }, delayMs);
        t.unref?.();
    }

    async function applyUpdate({ scheduleRestart = true } = {}) {
        if (inProgress) {
            return {
                ok: true,
                supported: true,
                hasUpdate: false,
                updated: false,
                restarted: false,
                status: 'in_progress',
                nodeId: config.nodeId,
                message: 'An update is already in progress on this node.',
            };
        }
        inProgress = true;
        try {
            const check = await checkForUpdates();
            if (!check.ok) {
                return { ...check, updated: false, restarted: false };
            }
            if (!check.supported || !check.hasUpdate) {
                // Critical safety guarantee: NEVER restart when no updates exist!
                return {
                    ...check,
                    updated: false,
                    restarted: false,
                };
            }

            const remote = config.updateRemote || 'origin';
            const branch = check.branch || 'main';
            const remoteRef = `${remote}/${branch}`;
            const fromCommit = check.currentCommit;

            log(`[updater] Applying update on ${config.nodeId}: ${fromCommit} → ${check.latestCommit} (${check.behindCount} commit(s))...`);
            try {
                await git(['pull', '--ff-only', remote, branch], 30000);
            } catch (_) {
                // Tracked files drifted locally; hard-reset tracked files to remote while preserving untracked data/ & .env.
                await git(['reset', '--hard', remoteRef], 30000);
            }

            let npmInstalled = false;
            if (check.depsChanged) {
                log(`[updater] package.json changed — running npm install --omit=dev...`);
                const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
                await execFileImpl(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
                    cwd: rootDir,
                    timeout: 120000,
                });
                npmInstalled = true;
            }

            const updatedLocal = await readLocalVersion();
            const toCommit = updatedLocal.shortCommit || check.latestCommit;

            if (scheduleRestart) {
                scheduleCleanRestart();
            }

            return {
                ok: true,
                supported: true,
                hasUpdate: true,
                updated: true,
                restarted: Boolean(scheduleRestart),
                status: 'updating',
                nodeId: config.nodeId,
                branch,
                fromCommit,
                toCommit,
                currentCommit: toCommit,
                latestCommit: toCommit,
                behindCount: check.behindCount,
                commits: check.commits,
                npmInstalled,
                message: `Updated ${fromCommit} → ${toCommit} (${check.behindCount} commit${check.behindCount === 1 ? '' : 's'}). Restarting node cleanly...`,
            };
        } catch (err) {
            return {
                ok: false,
                supported: true,
                hasUpdate: false,
                updated: false,
                restarted: false,
                status: 'update_failed',
                nodeId: config.nodeId,
                error: (err?.stderr || err?.message || 'Update failed').trim().slice(0, 300),
                message: `Update failed on ${config.nodeId}: ${(err?.message || 'unknown error').slice(0, 180)}`,
            };
        } finally {
            inProgress = false;
        }
    }

    return {
        readLocalVersion,
        getVersionSync,
        checkForUpdates,
        applyUpdate,
    };
}

module.exports = { createUpdater };
