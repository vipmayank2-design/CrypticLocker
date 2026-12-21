'use strict';

const crypto = require('crypto');
const CONSTANTS = require('../constants/cryptoConstants');

/**
 * ============================================================
 * CrypticLocker Crypto Engine
 * ============================================================
 *
 * Responsibilities:
 * - Generate cryptographic keys
 * - Derive keys using scrypt
 * - Encrypt / Decrypt Vault Master Key
 * - Encrypt / Decrypt file data
 * - Provide secure crypto utilities
 *
 * NOTE:
 * This file is the ONLY place where Node's crypto APIs
 * should be used directly.
 * ============================================================
 */

// ============================================================
// Private Helpers
// ============================================================

/**
 * Internal key derivation helper.
 */
function deriveKey(secret, salt) {

    return crypto.scryptSync(
        secret,
        salt,
        CONSTANTS.MASTER_KEY.LENGTH,
        {
            N: CONSTANTS.SCRYPT.N,
            r: CONSTANTS.SCRYPT.R,
            p: CONSTANTS.SCRYPT.P,
            maxmem: CONSTANTS.SCRYPT.MAX_MEMORY
        }
    );

}

/**
 * Encodes a buffer into CrypticLocker recovery key format.
 */
function encodeRecoveryKey(buffer) {

    const alphabet = CONSTANTS.RECOVERY.ALPHABET;
    let bits = 0;
    let value = 0;
    let output = '';

    for (const byte of buffer) {

        value = (value << 8) | byte;
        bits += 8;

        while (bits >= 5) {

            output += alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;

        }

    }

    if (bits > 0) {

        output += alphabet[(value << (5 - bits)) & 31];

    }

    return output;

}

// ============================================================
// Key Generation
// ============================================================

function generateVaultMasterKey() {

    return crypto.randomBytes(
        CONSTANTS.MASTER_KEY.LENGTH
    );

}

/**
 * Derives Password Unlock Key (PUK).
 */
function derivePasswordKey(password, salt) {

    if (typeof password !== 'string' || password.length === 0) {
        throw new Error('INVALID_PASSWORD');
    }

    if (!Buffer.isBuffer(salt)) {
        throw new Error('INVALID_SALT');
    }

    return deriveKey(password, salt);

}

/**
 * Generates a new USB 2FA keyfile payload (CLKEY1 fixed 120-byte binary format).
 * Layout:
 *   [0..5]   ASCII magic "CLKEY1"
 *   [6]      version (uint8 = 1)
 *   [7]      reserved (uint8 = 0)
 *   [8..23]  keyId (16 random bytes, non-secret identifier)
 *   [24..87] secret (64 random bytes, 512-bit secret)
 *   [88..119] SHA-256 checksum over bytes [0..87]
 */
function generateUsbKeyfile() {

    const spec = CONSTANTS.USB_KEYFILE;
    const magicBuf = Buffer.from(spec.MAGIC, 'ascii');
    const keyIdBuf = crypto.randomBytes(spec.KEY_ID_LENGTH);
    const secretBuf = crypto.randomBytes(spec.SECRET_LENGTH);

    const body = Buffer.concat([
        magicBuf,
        Buffer.from([spec.VERSION, spec.RESERVED_BYTE]),
        keyIdBuf,
        secretBuf
    ]);

    const checksum = crypto
        .createHash('sha256')
        .update(body)
        .digest();

    const fileBuffer = Buffer.concat([body, checksum]);

    const result = {
        keyId: keyIdBuf.toString('hex'),
        version: spec.VERSION,
        fileBuffer,
        secret: Buffer.from(secretBuf)
    };

    secretBuf.fill(0);

    return result;

}

/**
 * Parses and validates a USB 2FA keyfile buffer.
 * Verifies exact length, CLKEY1 magic, version, and SHA-256 integrity checksum.
 * Caller is responsible for wiping returned `secret` buffer via `.fill(0)`.
 */
function parseUsbKeyfile(buffer) {

    const spec = CONSTANTS.USB_KEYFILE;

    if (!Buffer.isBuffer(buffer)) {
        throw new Error('INVALID_KEYFILE_DATA');
    }

    if (buffer.length !== spec.FILE_LENGTH) {
        throw new Error('INVALID_KEYFILE_SIZE');
    }

    const magic = buffer
        .subarray(0, spec.MAGIC.length)
        .toString('ascii');

    if (magic !== spec.MAGIC) {
        throw new Error('INVALID_KEYFILE_MAGIC');
    }

    const version = buffer.readUInt8(spec.MAGIC.length);
    if (version !== spec.VERSION) {
        throw new Error('UNSUPPORTED_KEYFILE_VERSION');
    }

    const payloadEnd = spec.HEADER_LENGTH + spec.KEY_ID_LENGTH + spec.SECRET_LENGTH;
    const body = buffer.subarray(0, payloadEnd);
    const storedChecksum = buffer.subarray(payloadEnd, spec.FILE_LENGTH);
    const computedChecksum = crypto
        .createHash('sha256')
        .update(body)
        .digest();

    if (!crypto.timingSafeEqual(storedChecksum, computedChecksum)) {
        throw new Error('CORRUPTED_KEYFILE');
    }

    const keyIdStart = spec.HEADER_LENGTH;
    const keyIdEnd = keyIdStart + spec.KEY_ID_LENGTH;
    const keyId = buffer.subarray(keyIdStart, keyIdEnd).toString('hex');
    const secret = Buffer.from(buffer.subarray(keyIdEnd, payloadEnd));

    return {
        version,
        keyId,
        secret
    };

}

/**
 * Compares two hex key IDs in constant time.
 */
function keyIdsMatch(a, b) {

    if (typeof a !== 'string' || typeof b !== 'string') {
        return false;
    }

    const bufA = Buffer.from(a.toLowerCase(), 'utf8');
    const bufB = Buffer.from(b.toLowerCase(), 'utf8');

    if (bufA.length !== bufB.length) {
        return false;
    }

    return crypto.timingSafeEqual(bufA, bufB);

}

/**
 * Derives a 2-Factor Unlock Key from BOTH Master Password and USB Keyfile secret.
 * Uses domain-separated, length-prefixed HMAC-SHA256 followed by scrypt.
 * Neither the password alone nor the keyfile alone can derive this key.
 */
function deriveTwoFactorPasswordKey(password, keySecret, salt) {

    if (typeof password !== 'string' || password.length === 0) {
        throw new Error('INVALID_PASSWORD');
    }

    if (!Buffer.isBuffer(keySecret) || keySecret.length !== CONSTANTS.USB_KEYFILE.SECRET_LENGTH) {
        throw new Error('INVALID_KEYFILE_SECRET');
    }

    if (!Buffer.isBuffer(salt)) {
        throw new Error('INVALID_SALT');
    }

    const domainTag = Buffer.from(CONSTANTS.USB_KEYFILE.DOMAIN_TAG, 'utf8');
    const passwordBuf = Buffer.from(password, 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(passwordBuf.length, 0);

    let combinedSecret = null;

    try {

        combinedSecret = crypto
            .createHmac('sha256', keySecret)
            .update(domainTag)
            .update(lenBuf)
            .update(passwordBuf)
            .digest();

        return deriveKey(combinedSecret, salt);

    } finally {

        passwordBuf.fill(0);

        if (combinedSecret) {
            combinedSecret.fill(0);
        }

    }

}

/**
 * Generates cryptographically secure random salt bytes for scrypt.
 */
function generateSalt(length = CONSTANTS.SCRYPT.SALT_LENGTH) {

    return crypto.randomBytes(length);

}

/**
 * Derives Recovery Unlock Key (RUK).
 */
function deriveRecoveryKey(recoveryKey, salt) {

    if (typeof recoveryKey !== 'string' || recoveryKey.length === 0) {
        throw new Error('INVALID_RECOVERY_KEY');
    }

    if (!Buffer.isBuffer(salt)) {
        throw new Error('INVALID_SALT');
    }

    return deriveKey(recoveryKey, salt);

}

/**
 * Normalizes a recovery key.
 */
function normalizeRecoveryKey(recoveryKey) {

    if (typeof recoveryKey !== 'string') {
        throw new Error('INVALID_RECOVERY_KEY');
    }

    return recoveryKey
        .trim()
        .toUpperCase()
        .replace(/\s+/g, '')
        .replace(/-+/g, '-');

}

/**
 * Validates recovery key format.
 */
function validateRecoveryKey(recoveryKey) {

    const normalized = normalizeRecoveryKey(recoveryKey);

    if (!normalized.startsWith(CONSTANTS.RECOVERY.PREFIX + '-')) {
        return false;
    }

    const body = normalized.substring(
        CONSTANTS.RECOVERY.PREFIX.length + 1
    );

    const regex = new RegExp(
        `^[${CONSTANTS.RECOVERY.ALPHABET.replace(/[-[\]/{}()*+?.\\^$|]/g, '\\$&')}${CONSTANTS.RECOVERY.SEPARATOR}]+$`
    );

    return regex.test(body);

}

/**
 * Generates a permanent recovery key.
 */
function generateRecoveryKey() {

    const bytes = crypto.randomBytes(
        CONSTANTS.RECOVERY.BYTE_LENGTH
    );

    const encoded = encodeRecoveryKey(bytes);

    const groups = [];

    for (
        let i = 0;
        i < encoded.length;
        i += CONSTANTS.RECOVERY.GROUP_SIZE
    ) {

        groups.push(
            encoded.substring(
                i,
                i + CONSTANTS.RECOVERY.GROUP_SIZE
            )
        );

    }

    return (
        CONSTANTS.RECOVERY.PREFIX +
        CONSTANTS.RECOVERY.SEPARATOR +
        groups.join(CONSTANTS.RECOVERY.SEPARATOR)
    );

}

/**
 * Encrypts Vault Master Key using unlock key.
 */
function encryptVaultMasterKey(vaultMasterKey, unlockKey) {

    if (!Buffer.isBuffer(vaultMasterKey)) {
        throw new Error('INVALID_MASTER_KEY');
    }

    if (!Buffer.isBuffer(unlockKey)) {
        throw new Error('INVALID_UNLOCK_KEY');
    }

    if (
        vaultMasterKey.length !==
        CONSTANTS.MASTER_KEY.LENGTH
    ) {
        throw new Error(
            'INVALID_MASTER_KEY_LENGTH'
        );
    }

    if (
        unlockKey.length !==
        CONSTANTS.AES.KEY_LENGTH
    ) {
        throw new Error(
            'INVALID_UNLOCK_KEY_LENGTH'
        );
    }

    const iv = crypto.randomBytes(
        CONSTANTS.AES.IV_LENGTH
    );

    const cipher = crypto.createCipheriv(
        CONSTANTS.AES.ALGORITHM,
        unlockKey,
        iv
    );

    const encrypted = Buffer.concat([
        cipher.update(vaultMasterKey),
        cipher.final()
    ]);

    return {

        iv,

        authTag: cipher.getAuthTag(),

        encryptedVMK: encrypted

    };

}

/**
 * Decrypts Vault Master Key.
 */
function decryptVaultMasterKey(packageData, unlockKey) {

    if (
        !packageData ||
        !Buffer.isBuffer(packageData.iv) ||
        !Buffer.isBuffer(packageData.authTag) ||
        !Buffer.isBuffer(packageData.encryptedVMK)
    ) {
        throw new Error(
            'INVALID_VMK_PACKAGE'
        );
    }

    if (
        unlockKey.length !==
        CONSTANTS.AES.KEY_LENGTH
    ) {
        throw new Error(
            'INVALID_UNLOCK_KEY_LENGTH'
        );
    }

    if (!Buffer.isBuffer(unlockKey)) {
        throw new Error('INVALID_UNLOCK_KEY');
    }

    const decipher = crypto.createDecipheriv(

        CONSTANTS.AES.ALGORITHM,

        unlockKey,

        packageData.iv

    );

    decipher.setAuthTag(
        packageData.authTag
    );

    return Buffer.concat([

        decipher.update(
            packageData.encryptedVMK
        ),

        decipher.final()

    ]);

}

/**
 * Encrypts Recovery Key using Vault Master Key.
 */
function encryptRecoveryKey(
    recoveryKey,
    vaultMasterKey
) {

    if (typeof recoveryKey !== 'string') {
        throw new Error('INVALID_RECOVERY_KEY');
    }

    if (!Buffer.isBuffer(vaultMasterKey)) {
        throw new Error('INVALID_MASTER_KEY');
    }

    const iv =
        crypto.randomBytes(
            CONSTANTS.AES.IV_LENGTH
        );

    const cipher =
        crypto.createCipheriv(
            CONSTANTS.AES.ALGORITHM,
            vaultMasterKey,
            iv
        );

    const encrypted =
        Buffer.concat([
            cipher.update(
                recoveryKey,
                'utf8'
            ),
            cipher.final()
        ]);

    return {

        iv,

        authTag:
            cipher.getAuthTag(),

        encryptedRecoveryKey:
            encrypted

    };

}

/**
 * Decrypts Recovery Key using Vault Master Key.
 */
function decryptRecoveryKey(
    packageData,
    vaultMasterKey
) {

    if (!Buffer.isBuffer(vaultMasterKey)) {
        throw new Error('INVALID_MASTER_KEY');
    }

    const decipher =
        crypto.createDecipheriv(

            CONSTANTS.AES.ALGORITHM,

            vaultMasterKey,

            packageData.iv

        );

    decipher.setAuthTag(
        packageData.authTag
    );

    return Buffer.concat([

        decipher.update(
            packageData.encryptedRecoveryKey
        ),

        decipher.final()

    ]).toString('utf8');

}

module.exports = Object.freeze({

    generateVaultMasterKey,
    generateSalt,
    derivePasswordKey,
    deriveTwoFactorPasswordKey,
    deriveRecoveryKey,
    generateUsbKeyfile,
    parseUsbKeyfile,
    keyIdsMatch,
    normalizeRecoveryKey,
    validateRecoveryKey,
    generateRecoveryKey,
    encryptVaultMasterKey,
    decryptVaultMasterKey,
    encryptRecoveryKey,
    decryptRecoveryKey

});