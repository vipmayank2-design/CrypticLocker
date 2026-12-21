'use strict';

/**
 * ============================================================
 * CrypticLocker USB Keyfile Manager
 * ============================================================
 * Cross-platform (Windows / macOS / Linux) removable drive
 * discovery, keyfile scanning, safe atomic keyfile writing,
 * and keyfile integrity verification.
 *
 * Uses zero native C++ dependencies and zero network calls.
 * All cryptographic operations delegate to vaultCrypto.
 * ============================================================
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const CONSTANTS = require('../constants/cryptoConstants');
const vaultCrypto = require('../crypto/vaultCrypto');

const KEYFILE_SPEC = CONSTANTS.USB_KEYFILE;

/**
 * Checks whether a vault.json config has USB 2FA enabled.
 */
function isTwoFactorConfigEnabled(config) {
    return (
        !!config &&
        typeof config === 'object' &&
        !!config.twoFactor &&
        config.twoFactor.enabled === true &&
        config.twoFactor.type === KEYFILE_SPEC.TYPE &&
        typeof config.twoFactor.keyId === 'string' &&
        config.twoFactor.keyId.length > 0
    );
}

/**
 * Builds a user-friendly label for a drive/mount point.
 */
function buildDriveLabel(mountPath, volumeName, removable) {
    const cleanMount = String(mountPath || '').trim();
    const cleanName = typeof volumeName === 'string' ? volumeName.trim() : '';

    if (cleanName) {
        return `${cleanName} (${cleanMount})`;
    }

    if (process.platform === 'win32') {
        return removable
            ? `USB Drive (${cleanMount})`
            : `Drive (${cleanMount})`;
    }

    return path.basename(cleanMount) || cleanMount;
}

const SYSTEM_BOOT_VOLUME_NAMES = new Set([
    'VTOYEFI',
    'EFI',
    'ESP',
    'BOOT',
    'SYSTEM',
    'SYSTEM RESERVED',
    'RECOVERY',
    'WINDOWS RE TOOLS',
    'PREBOOT',
    'ISCPREBOOT',
    'XARTS',
    'UPDATE'
]);

const MACOS_INTERNAL_VOLUME_NAMES = new Set([
    'MACINTOSH HD',
    'MACINTOSH HD - DATA',
    'VM',
    'HARDWARE'
]);

const BOOT_PARTITION_MAX_BYTES = 512 * 1024 * 1024;

function isSystemBootVolume(volumeName, totalBytes, platform = process.platform) {
    const clean = typeof volumeName === 'string' ? volumeName.trim().toUpperCase() : '';
    if (!clean) return false;

    if (platform === 'darwin') {
        if (clean.startsWith('COM.APPLE.') || MACOS_INTERNAL_VOLUME_NAMES.has(clean)) {
            return true;
        }
    }

    if (SYSTEM_BOOT_VOLUME_NAMES.has(clean)) {
        // Guard: only hide small boot/EFI partitions (<= 512 MB), never a full data drive
        if (!Number.isFinite(totalBytes) || totalBytes <= BOOT_PARTITION_MAX_BYTES) {
            return true;
        }
    }

    return false;
}

/**
 * Reads total/free bytes for a mount path via Node's built-in fs.promises.statfs.
 * Safely returns nulls on older runtimes or virtual filesystems.
 */
async function getMountSizeInfo(mountPath) {
    if (typeof fsp.statfs !== 'function') {
        return { freeBytes: null, totalBytes: null };
    }
    try {
        const info = await fsp.statfs(mountPath);
        const bsize = Number(info.bsize);
        const blocks = Number(info.blocks);
        const bavail = Number(info.bavail);
        const totalBytes = Number.isFinite(bsize) && Number.isFinite(blocks) && blocks > 0
            ? bsize * blocks
            : null;
        const freeBytes = Number.isFinite(bsize) && Number.isFinite(bavail) && bavail >= 0
            ? bsize * bavail
            : null;
        return { freeBytes, totalBytes };
    } catch {
        return { freeBytes: null, totalBytes: null };
    }
}

/**
 * Runs a quick PowerShell command to list Windows logical drives without shell interpolation.
 */
function runWindowsDriveQuery() {
    return new Promise((resolve) => {
        const script =
            'Get-CimInstance Win32_LogicalDisk | ' +
            'Where-Object { $_.DriveType -eq 2 -or $_.DriveType -eq 3 } | ' +
            'Select-Object DeviceID,VolumeName,DriveType,FileSystem,Size,FreeSpace | ' +
            'ConvertTo-Json -Compress';

        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', script],
            {
                timeout: 4500,
                windowsHide: true,
                maxBuffer: 1024 * 1024
            },
            (err, stdout) => {
                if (err || !stdout || !stdout.trim()) {
                    resolve(null);
                    return;
                }
                try {
                    const parsed = JSON.parse(stdout.trim());
                    resolve(Array.isArray(parsed) ? parsed : [parsed]);
                } catch {
                    resolve(null);
                }
            }
        );
    });
}

/**
 * Lists mounted drives across Windows, macOS, and Linux.
 * Returns removable USB drives first, followed by optional non-system fixed drives.
 */
async function listMountedDrives() {
    const drives = [];

    if (process.platform === 'win32') {
        const systemDrive = (process.env.SystemDrive || 'C:').toUpperCase();
        const cimDrives = await runWindowsDriveQuery();

        if (Array.isArray(cimDrives) && cimDrives.length > 0) {
            for (const entry of cimDrives) {
                const deviceId = typeof entry.DeviceID === 'string' ? entry.DeviceID.trim().toUpperCase() : '';
                if (!deviceId || deviceId === systemDrive) {
                    continue;
                }
                const mountPath = deviceId.endsWith('\\') ? deviceId : `${deviceId}\\`;
                const removable = Number(entry.DriveType) === 2;
                const freeBytes = Number(entry.FreeSpace);
                const totalBytes = Number(entry.Size);
                const volumeName = typeof entry.VolumeName === 'string' ? entry.VolumeName.trim() : '';
                const fileSystem = typeof entry.FileSystem === 'string' ? entry.FileSystem.trim() : '';

                // Skip hidden/boot EFI partitions created by tools like Ventoy or Windows installers
                if (isSystemBootVolume(volumeName, totalBytes)) {
                    continue;
                }

                drives.push({
                    mountPath,
                    volumeName,
                    fileSystem,
                    label: buildDriveLabel(mountPath, volumeName, removable),
                    removable,
                    freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
                    totalBytes: Number.isFinite(totalBytes) ? totalBytes : null
                });
            }
        } else {
            // Safe pure-FS fallback scanning D:\ through Z:\ if PowerShell is unavailable
            for (let code = 68; code <= 90; code++) {
                const letter = String.fromCharCode(code);
                const deviceId = `${letter}:`;
                if (deviceId === systemDrive) {
                    continue;
                }
                const mountPath = `${deviceId}\\`;
                try {
                    await fsp.access(mountPath, fs.constants.R_OK);
                    drives.push({
                        mountPath,
                        volumeName: '',
                        label: buildDriveLabel(mountPath, '', true),
                        removable: true,
                        freeBytes: null,
                        totalBytes: null
                    });
                } catch {
                    // Drive not mounted
                }
            }
        }
    } else if (process.platform === 'darwin') {
        const volumesRoot = '/Volumes';
        try {
            const entries = await fsp.readdir(volumesRoot, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.name.startsWith('.')) {
                    continue;
                }
                const fullPath = path.join(volumesRoot, entry.name);
                try {
                    const lstat = await fsp.lstat(fullPath);
                    if (lstat.isSymbolicLink()) {
                        const target = await fsp.readlink(fullPath);
                        if (target === '/' || path.resolve(volumesRoot, target) === '/') {
                            continue;
                        }
                    }
                    const stat = await fsp.stat(fullPath);
                    if (!stat.isDirectory()) {
                        continue;
                    }
                    const { freeBytes, totalBytes } = await getMountSizeInfo(fullPath);
                    if (isSystemBootVolume(entry.name, totalBytes, 'darwin')) {
                        continue;
                    }
                    drives.push({
                        mountPath: fullPath,
                        volumeName: entry.name,
                        fileSystem: '',
                        label: buildDriveLabel(fullPath, entry.name, true),
                        removable: true,
                        freeBytes,
                        totalBytes
                    });
                } catch {
                    // Skip unreadable volume
                }
            }
        } catch {
            // /Volumes unavailable
        }
    } else {
        // Linux: scan /media/<user>, /run/media/<user>, and /mnt
        let username = '';
        try {
            username = os.userInfo().username || '';
        } catch {
            username = process.env.USER || '';
        }

        const roots = [];
        if (username) {
            roots.push(path.join('/media', username));
            roots.push(path.join('/run/media', username));
        }
        roots.push('/media');
        roots.push('/mnt');

        const seenPaths = new Set();

        for (const root of roots) {
            try {
                const entries = await fsp.readdir(root, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.name.startsWith('.')) {
                        continue;
                    }
                    if (username && root === '/media' && entry.name === username) {
                        continue;
                    }
                    const fullPath = path.join(root, entry.name);
                    if (seenPaths.has(fullPath)) {
                        continue;
                    }
                    try {
                        const stat = await fsp.stat(fullPath);
                        if (!stat.isDirectory()) {
                            continue;
                        }
                        const { freeBytes, totalBytes } = await getMountSizeInfo(fullPath);
                        if (isSystemBootVolume(entry.name, totalBytes, 'linux')) {
                            continue;
                        }
                        seenPaths.add(fullPath);
                        drives.push({
                            mountPath: fullPath,
                            volumeName: entry.name,
                            fileSystem: '',
                            label: buildDriveLabel(fullPath, entry.name, true),
                            removable: true,
                            freeBytes,
                            totalBytes
                        });
                    } catch {
                        // Skip unreadable mount
                    }
                }
            } catch {
                // Root doesn't exist on this distro
            }
        }
    }

    drives.sort((a, b) => {
        if (a.removable !== b.removable) {
            return a.removable ? -1 : 1;
        }
        const sizeA = Number.isFinite(a.totalBytes) ? a.totalBytes : 0;
        const sizeB = Number.isFinite(b.totalBytes) ? b.totalBytes : 0;
        if (sizeA !== sizeB) {
            return sizeB - sizeA;
        }
        return a.mountPath.localeCompare(b.mountPath);
    });

    return drives;
}

/**
 * Safely reads and validates a .clkey file from disk.
 * Never leaves the file handle open; caller must wipe returned `secret` buffer.
 */
async function readAndParseKeyfile(filePath) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        throw new Error('KEYFILE_PATH_REQUIRED');
    }

    let stat;
    try {
        stat = await fsp.stat(filePath);
    } catch (err) {
        const error = new Error('KEYFILE_NOT_FOUND');
        error.code = err.code || 'ENOENT';
        throw error;
    }

    if (!stat.isFile()) {
        throw new Error('KEYFILE_NOT_A_FILE');
    }

    if (stat.size !== KEYFILE_SPEC.FILE_LENGTH) {
        throw new Error('INVALID_KEYFILE_SIZE');
    }

    const buffer = await fsp.readFile(filePath);
    try {
        return vaultCrypto.parseUsbKeyfile(buffer);
    } finally {
        buffer.fill(0);
    }
}

/**
 * Validates keyfile metadata without returning its secret.
 */
async function inspectKeyfile(filePath, expectedKeyId = null) {
    const parsed = await readAndParseKeyfile(filePath);
    try {
        const matchesVault =
            expectedKeyId
                ? vaultCrypto.keyIdsMatch(parsed.keyId, expectedKeyId)
                : true;
        return {
            valid: true,
            path: filePath,
            fileName: path.basename(filePath),
            keyId: parsed.keyId,
            version: parsed.version,
            matchesVault
        };
    } finally {
        parsed.secret.fill(0);
    }
}

/**
 * Scans mounted drives (root and CrypticLocker subfolder) for valid .clkey files.
 * Never returns secret key bytes.
 */
async function scanMountedDrivesForKeyfiles(expectedKeyId = null) {
    const drives = await listMountedDrives();
    const found = [];
    const seenFiles = new Set();
    const extSuffix = `.${KEYFILE_SPEC.EXTENSION}`;

    for (const drive of drives) {
        const candidateDirs = [
            drive.mountPath,
            path.join(drive.mountPath, 'CrypticLocker')
        ];

        for (const dir of candidateDirs) {
            let entries;
            try {
                entries = await fsp.readdir(dir, { withFileTypes: true });
            } catch {
                continue;
            }

            for (const entry of entries) {
                if (!entry.isFile()) {
                    continue;
                }
                if (!entry.name.toLowerCase().endsWith(extSuffix)) {
                    continue;
                }
                const fullPath = path.join(dir, entry.name);
                if (seenFiles.has(fullPath)) {
                    continue;
                }
                seenFiles.add(fullPath);

                try {
                    const info = await inspectKeyfile(fullPath, expectedKeyId);
                    found.push({
                        ...info,
                        driveLabel: drive.label,
                        mountPath: drive.mountPath,
                        removable: drive.removable
                    });
                } catch {
                    // Ignore invalid/unrelated .clkey files during background scan
                }
            }
        }
    }

    // Prioritize matching + removable drives first
    found.sort((a, b) => {
        if (a.matchesVault !== b.matchesVault) {
            return a.matchesVault ? -1 : 1;
        }
        if (a.removable !== b.removable) {
            return a.removable ? -1 : 1;
        }
        return a.path.localeCompare(b.path);
    });

    return {
        drives,
        keyfiles: found
    };
}

/**
 * Writes a generated keyfile buffer safely to disk and verifies it via read-back.
 * Uses temp file + rename when possible and ensures exact byte match before returning.
 */
async function writeAndVerifyKeyfile(targetPath, fileBuffer) {
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
        throw new Error('KEYFILE_TARGET_REQUIRED');
    }
    if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length !== KEYFILE_SPEC.FILE_LENGTH) {
        throw new Error('INVALID_KEYFILE_DATA');
    }

    const parentDir = path.dirname(targetPath);
    let parentExists = false;
    try {
        const parentStat = await fsp.stat(parentDir);
        parentExists = parentStat.isDirectory();
    } catch {
        parentExists = false;
    }

    if (!parentExists) {
        await fsp.mkdir(parentDir, { recursive: true });
    }

    const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    let handle = null;

    try {
        handle = await fsp.open(tempPath, 'w', 0o600);
        await handle.writeFile(fileBuffer);
        try {
            await handle.sync();
        } catch (syncErr) {
            // Some removable FAT/exFAT drivers return EINVAL/EPERM/ENOSYS on fsync;
            // we verify exact byte equality via read-back immediately below.
            if (syncErr?.code !== 'EINVAL' && syncErr?.code !== 'EPERM' && syncErr?.code !== 'ENOSYS') {
                throw syncErr;
            }
        }
        await handle.close();
        handle = null;

        await fsp.rename(tempPath, targetPath);

        // Read back from target drive to ensure media write actually succeeded
        const readBack = await fsp.readFile(targetPath);
        try {
            if (!readBack.equals(fileBuffer)) {
                throw new Error('KEYFILE_VERIFY_FAILED');
            }
            const parsed = vaultCrypto.parseUsbKeyfile(readBack);
            parsed.secret.fill(0);
        } finally {
            readBack.fill(0);
        }

        return targetPath;
    } catch (err) {
        if (handle) {
            try { await handle.close(); } catch { }
        }
        try { await fsp.unlink(tempPath); } catch { }
        throw err;
    }
}

/**
 * Copies an existing keyfile to a backup destination and verifies checksum & exact match.
 */
async function backupKeyfile(sourcePath, destinationPath) {
    const resolvedSource = path.resolve(sourcePath);
    const resolvedDest = path.resolve(destinationPath);
    if (resolvedSource === resolvedDest) {
        throw new Error('BACKUP_SAME_PATH');
    }

    const sourceParsed = await readAndParseKeyfile(resolvedSource);
    sourceParsed.secret.fill(0);

    const sourceBuffer = await fsp.readFile(resolvedSource);
    try {
        return await writeAndVerifyKeyfile(resolvedDest, sourceBuffer);
    } finally {
        sourceBuffer.fill(0);
    }
}

/**
 * Returns a human-friendly error message for a USB keyfile error code.
 */
function getFriendlyKeyfileError(error) {
    const code = error?.message || error?.code || '';
    switch (code) {
        case 'KEYFILE_PATH_REQUIRED':
            return 'Please select your USB keyfile (CrypticLocker.clkey).';
        case 'KEYFILE_NOT_FOUND':
        case 'ENOENT':
        case 'ENODEV':
        case 'ENXIO':
            return 'USB keyfile not found. Please connect your pen drive and try again.';
        case 'KEYFILE_NOT_A_FILE':
            return 'The selected path is not a valid keyfile.';
        case 'INVALID_KEYFILE_SIZE':
        case 'INVALID_KEYFILE_MAGIC':
        case 'UNSUPPORTED_KEYFILE_VERSION':
            return 'This file is not a valid CrypticLocker USB keyfile (.clkey).';
        case 'CORRUPTED_KEYFILE':
            return 'The selected USB keyfile is corrupted or damaged.';
        case 'KEYFILE_VERIFY_FAILED':
            return 'Could not verify the keyfile written to the selected drive.';
        case 'BACKUP_SAME_PATH':
            return 'Please choose a different location for the backup copy.';
        default:
            return 'Unable to read the USB keyfile. Check drive permissions and connection.';
    }
}

module.exports = Object.freeze({
    isTwoFactorConfigEnabled,
    isSystemBootVolume,
    listMountedDrives,
    readAndParseKeyfile,
    inspectKeyfile,
    scanMountedDrivesForKeyfiles,
    writeAndVerifyKeyfile,
    backupKeyfile,
    getFriendlyKeyfileError
});
