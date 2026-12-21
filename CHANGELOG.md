# Changelog

All notable changes to CrypticLocker will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-21

### Added
- **Optional USB 2-Factor Unlock Mode (`Master Password + USB Keyfile`)**: Normal password-only mode remains the default. Users who want hardware-backed 2FA can enable USB 2-Factor Mode in **Settings → Security**, which requires both their Master Password and a verified 120-byte `CrypticLocker.clkey` file (`CLKEY1` magic + version + 16-byte key ID + 64-byte CSPRNG secret + SHA-256 checksum).
- **Cryptographic 2FA Key Wrapping**: When 2FA is active, the Vault Master Key (VMK) is wrapped using a key derived from both the password and USB keyfile secret via domain-separated HMAC-SHA256 + `scrypt` (`N=16384, r=8, p=1`). Neither the password alone nor the keyfile alone can decrypt the vault.
- **Auto-Lock on USB Unplug Toggle**: When enabled (default ON while 2FA is active), CrypticLocker monitors the connected keyfile every 2 seconds, wipes the in-memory VMK immediately when the USB drive is removed, locks the vault, and displays a clear warning banner on the unlock screen.
- **Cross-Platform USB Drive Detection (`Windows / macOS / Linux`)**: Zero native C++ dependencies. Detects mounted drives across Windows, macOS (`/Volumes`), and Linux (`/media`, `/run/media`, `/mnt`), reports available space via `fs.promises.statfs` / Windows CIM, and filters out small boot/EFI/recovery partitions (`<= 512 MB`, e.g., `VTOYEFI`, `EFI`, `ESP`, `RECOVERY`) plus macOS internal system volumes so users do not accidentally select hidden boot partitions.
- **Keyfile Backup & Recovery Safety**: Added **Save Backup Copy** for creating verified `.clkey` backups, rejected saving keyfiles inside the vault directory, and ensured resetting via the permanent `CKRV-...` Recovery Key cleanly disables USB 2FA so users are never stranded if a USB drive is lost.
- **Offline "What's New" Release Notes**: Added bundled local release notes with an unread indicator dot (`●`) in **About** and **Settings → About**, tracked locally via `lastSeenVersion` in `settings.json` with zero network calls.
- **Manual Check for Updates Link**: Enabled **Check for Updates** in Settings to open the GitHub Releases page directly in the user's browser — zero background network requests or phone-homes.

### Fixed
- Fixed Windows drive-root `EPERM` error when calling `mkdir` on an existing root path (e.g., `E:\`) while writing `CrypticLocker.clkey`, and safely tolerated `EINVAL`/`EPERM`/`ENOSYS` on `fsync` for removable FAT/exFAT drivers (read-back byte verification always runs).
- Avoided modifying `settings.json` if enabling USB 2FA fails due to an incorrect password.

## [1.0.0] - 2026-11-18

### Added

#### Core Security
- AES-256-GCM file and folder encryption with per-file unique 96-bit IVs
- scrypt key derivation (N=16384, r=8, p=1) for master password hashing
- Vault Master Key (VMK) envelope architecture with dual-key encryption
- 256-bit recovery key system (`CKRV-...`) using `scrypt` key derivation (`N=16384, r=8, p=1`)
- Progressive lockout ladder with exponential cooldown after failed attempts
- Auto-lock on idle timeout (configurable) and OS sleep/screen-lock events
- In-memory key scrubbing on vault lock and session destruction

#### File & Folder Management
- Add files and folders to vault with COPY (preserve source) or MOVE (migrate and delete source) modes
- Restore files and folders from vault back to their original location
- Bulk selection and operations (add, restore, delete)
- Real-time search and column-based sorting
- Context-aware empty state engine with actionable guidance

#### Capsule Engine (.clpack)
- Secure capsule export for sharing encrypted files between users
- Single file/folder and multi-item capsule packaging
- Capsule import with merge into existing vault
- Password-protected capsule packages with independent encryption

#### Vault Backup & Restore (.clvault)
- Full vault export to encrypted `.clvault` archive format
- Full vault import and restore from `.clvault` archives
- Pre-check disk quota validation before export/import
- Tamper-evident archive format with integrity checksums

#### Performance
- Adaptive Hardware-Aware I/O Acceleration Engine
- Dynamic buffer scaling based on host RAM (512 KB to 16 MB)
- Up to ~600% throughput improvement over legacy baseline
- Interactive acceleration tier selection during operations

#### Quarantine & Recovery
- Orphaned file detection and isolation
- Deep byte inspection without decrypting payload data
- One-click orphan recovery or permanent purging
- Vault integrity checking system

#### User Interface
- Dark, Light, and System theme support
- Glassmorphic floating tooltip system (zero browser tooltips)
- Custom scrollbars across all pages
- Responsive layout with clean, professional design

#### Platform Support
- Windows NSIS installer with desktop/start menu shortcuts
- Windows portable edition (zero-installation, USB-ready)
- macOS DMG for Apple Silicon (M1/M2/M3/M4) and Intel
- Linux AppImage and .deb packages
- Native file associations for `.clvault` and `.clpack`
- Windows taskbar integration with explicit AppUserModelId

#### Developer Experience
- 16 automated test suites covering all core modules
- GitHub Actions CI/CD for multi-platform builds
- Cross-platform build scripts (Windows, macOS, Linux)
