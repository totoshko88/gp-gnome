/*
 * GlobalProtect VPN Indicator
 * GNOME Shell Extension
 *
 * Copyright (C) 2025 Anton Isaiev <totoshko88@gmail.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {parseManualGatewayOutput} from './gatewayParser.js';

const COMMAND_TIMEOUT_DEFAULT = 10;
const COMMAND_TIMEOUT_MFA = 30;
const COMMAND_TIMEOUT_LOG_COLLECTION = 60;
const COMMAND_TIMEOUT_SHOW = 5;
const RETRY_DELAY_MS = 1000;
const GATEWAY_RETRY_DELAY_MS = 3000;
const DISCONNECT_POLL_INTERVAL_MS = 1000;
const DISCONNECT_POLL_MAX_ATTEMPTS = 15;
const MAX_RETRY_COUNT = 2;

// CLI error patterns that trigger retry
const RETRYABLE_ERROR_PATTERNS = [
    'already established',
    'Unable to establish a new GlobalProtect connection'
];

// Permission error patterns
const PERMISSION_ERROR_PATTERNS = [
    'another user',
    'different user',
    'owned by',
    'permission denied',
    'same user or another user'
];

// Permission error message
const PERMISSION_ERROR_MESSAGE =
    'GlobalProtect is running under a different user account. Please run the command as the correct user or restart GlobalProtect.';

/**
 * GlobalProtect CLI client wrapper
 * Provides async methods for interacting with GlobalProtect CLI
 */
export class GlobalProtectClient {
    constructor(settings) {
        this._settings = settings;
        this._commandPath = 'globalprotect';
        this._cancellable = new Gio.Cancellable();
        this._timeoutIds = new Set();
        this._cancelledSignalId = null;
        // The subprocess currently running, so an explicit user cancel can
        // kill a long-lived `connect` (which blocks on browser SAML/MFA auth)
        // instead of waiting for the command timeout to expire.
        this._activeProc = null;
        // Last error logged per context, so a repeating poll failure (e.g. the
        // CLI being absent) is logged once rather than every few seconds.
        this._lastLoggedError = new Map();
    }

    /**
     * Log an error for a polled operation only when its message changes, to
     * avoid flooding the journal with the same line on every poll. Pass a
     * null message to clear the context after a successful call.
     * @param {string} context - Stable key identifying the operation.
     * @param {?string} message - Error message, or null to reset.
     * @private
     */
    _logPollError(context, message) {
        if (message === null) {
            this._lastLoggedError.delete(context);
            return;
        }
        if (this._lastLoggedError.get(context) === message) {
            return;
        }
        this._lastLoggedError.set(context, message);
        console.error(`${context}: ${message}`);
    }

    /**
     * Check if GlobalProtect CLI is available
     * @returns {boolean} True if command is available
     */
    isCommandAvailable() {
        const result = GLib.find_program_in_path(this._commandPath);
        return result !== null;
    }

    /**
     * Execute a GlobalProtect command with timeout and cancellable
     * @param {string[]} args - Command arguments
     * @param {number} timeoutSeconds - Timeout in seconds
     * @returns {Promise<{stdout: string, stderr: string, success: boolean}>}
     * @private
     */
    async _executeCommand(args, timeoutSeconds = COMMAND_TIMEOUT_DEFAULT) {
        if (!this.isCommandAvailable()) {
            throw new Error('GlobalProtect CLI is not installed or not in PATH');
        }

        if (!this._cancellable || this._cancellable.is_cancelled()) {
            throw new Error('Operation cancelled before execution');
        }

        return new Promise((resolve, reject) => {
            let timeoutId = null;
            let completed = false;
            let proc = null;

            const cleanup = () => {
                if (completed) return;
                completed = true;

                if (timeoutId && this._timeoutIds.has(timeoutId)) {
                    try {
                        GLib.source_remove(timeoutId);
                    } catch (e) {
                        // Source may already be removed.
                    }
                    this._timeoutIds.delete(timeoutId);
                }
            };

            try {
                proc = Gio.Subprocess.new(
                    [this._commandPath, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (e) {
                reject(new Error(`Failed to start command: ${e.message}`));
                return;
            }

            this._activeProc = proc;

            const finish = () => {
                cleanup();
                if (this._activeProc === proc) {
                    this._activeProc = null;
                }
            };

            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSeconds, () => {
                if (completed) return GLib.SOURCE_REMOVE;
                finish();
                try {
                    proc.force_exit();
                } catch (e) {
                    // Process may have already exited.
                }
                reject(new Error(`Command timed out after ${timeoutSeconds} seconds`));
                return GLib.SOURCE_REMOVE;
            });
            this._timeoutIds.add(timeoutId);

            proc.communicate_utf8_async(null, this._cancellable, (proc, result) => {
                finish();

                if (this._cancellable && this._cancellable.is_cancelled()) {
                    reject(new Error('Operation cancelled'));
                    return;
                }

                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    resolve({
                        stdout: stdout || '',
                        stderr: stderr || '',
                        success: proc.get_successful()
                    });
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    /**
     * Delay helper using GLib.timeout_add with cancellation support
     * @param {number} ms - Milliseconds to delay
     * @returns {Promise<void>}
     * @private
     */
    async _delay(ms) {
        if (!this._cancellable || this._cancellable.is_cancelled()) {
            throw new Error('Operation cancelled');
        }

        return new Promise((resolve, reject) => {
            const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timeoutIds.delete(timeoutId);
                if (this._cancellable && this._cancellable.is_cancelled()) {
                    reject(new Error('Operation cancelled'));
                } else {
                    resolve();
                }
                return GLib.SOURCE_REMOVE;
            });
            this._timeoutIds.add(timeoutId);
        });
    }

    /**
     * Connect to GlobalProtect VPN with retry logic
     * @param {string} portal - Portal address
     * @param {Function} statusCallback - Optional callback for MFA status updates
     * @param {number} retryCount - Internal retry counter
     * @param {string} username - Optional username for connection
     * @returns {Promise<{success: boolean, message: string, mfaRequired: boolean, mfaFailed: boolean}>}
     */
    async connect(portal, statusCallback = null, retryCount = 0, username = null) {
        if (!portal || typeof portal !== 'string' || portal.trim().length === 0) {
            throw new TypeError('Portal address must be a non-empty string');
        }

        if (statusCallback && typeof statusCallback !== 'function') {
            throw new TypeError('Status callback must be a function');
        }

        if (statusCallback) {
            const message =
                retryCount > 0
                    ? `Retrying connection (attempt ${retryCount + 1})...`
                    : 'Initiating connection...';
            statusCallback('connecting', message);
        }

        const args = ['connect', '--portal', portal];
        if (username) {
            args.push('--username', username);
        }

        const result = await this._executeCommand(args, COMMAND_TIMEOUT_MFA);
        const output = result.stdout + result.stderr;

        // Handle "already established" CLI bug
        if (
            output.includes('already established') ||
            output.includes('Unable to establish a new GlobalProtect connection')
        ) {
            if (retryCount < MAX_RETRY_COUNT) {
                await this._delay(RETRY_DELAY_MS);
                return this.connect(portal, statusCallback, retryCount + 1, username);
            }

            const status = await this.getStatus();
            if (status.connected) {
                return {success: true, message: 'Already connected', mfaRequired: false, mfaFailed: false};
            }
        }

        const mfaFailed = this._detectMfaFailure(result.stdout, result.stderr);
        if (mfaFailed) {
            if (statusCallback) {
                statusCallback('mfa-failed', 'Authentication failed or timed out');
            }
            throw new Error('MFA authentication failed or timed out');
        }

        const mfaRequired = this._detectMfaInProgress(result.stdout, result.stderr);
        if (mfaRequired) {
            if (statusCallback) {
                statusCallback('mfa-waiting', 'Waiting for authentication...');
            }
            return {
                success: true,
                message: 'Waiting for MFA authentication',
                mfaRequired: true,
                mfaFailed: false
            };
        }

        if (!result.success) {
            throw new Error(result.stderr || 'Connection failed');
        }

        const connectionSuccess = this._detectConnectionSuccess(result.stdout);
        if (statusCallback) {
            statusCallback('connected', 'Connection established');
        }

        return {success: connectionSuccess, message: result.stdout, mfaRequired: false, mfaFailed: false};
    }

    _detectMfaInProgress(stdout, stderr) {
        const output = (stdout + stderr).toLowerCase();
        const patterns = [
            'waiting for authentication',
            'authenticate',
            'browser',
            'saml',
            'multi-factor',
            'mfa'
        ];
        return patterns.some(pattern => output.includes(pattern));
    }

    _detectMfaFailure(stdout, stderr) {
        const output = (stdout + stderr).toLowerCase();
        const patterns = ['authentication failed', 'authentication timeout', 'authentication cancelled'];
        return patterns.some(pattern => output.includes(pattern));
    }

    _detectConnectionSuccess(stdout) {
        const output = stdout.toLowerCase();
        return ['connected', 'connection established', 'successfully connected'].some(pattern =>
            output.includes(pattern)
        );
    }

    /**
     * Disconnect from GlobalProtect VPN
     * @param {number} retryCount - Internal retry counter
     * @returns {Promise<string>}
     */
    async disconnect(retryCount = 0) {
        const result = await this._executeCommand(['disconnect'], COMMAND_TIMEOUT_DEFAULT);
        const output = result.stdout + result.stderr;

        if (
            output.includes('already established') ||
            output.includes('Unable to establish a new GlobalProtect connection')
        ) {
            if (retryCount < MAX_RETRY_COUNT) {
                await this._delay(RETRY_DELAY_MS);
                return this.disconnect(retryCount + 1);
            }
        }

        const lowerOutput = output.toLowerCase();
        if (lowerOutput.includes('disconnect') || lowerOutput.includes('success') || result.success) {
            return result.stdout || result.stderr || 'Disconnected';
        }

        throw new Error(result.stderr || 'Disconnection failed');
    }

    /**
     * Get current VPN status
     * @returns {Promise<Object>}
     */
    async getStatus() {
        try {
            const result = await this._executeCommand(['show', '--status'], 5);
            const status = {connected: false, portal: null, gateway: null};

            if (result.success && result.stdout) {
                const lines = result.stdout.split('\n');
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (trimmed.toLowerCase().includes('status:')) {
                        const statusValue = trimmed.split(':')[1]?.trim().toLowerCase();
                        status.connected = statusValue === 'connected';
                    }
                    if (trimmed.toLowerCase().includes('portal:')) {
                        status.portal = trimmed.split(':')[1]?.trim() || null;
                    }
                    if (trimmed.toLowerCase().includes('gateway:')) {
                        status.gateway = trimmed.split(':')[1]?.trim() || null;
                    }
                }
            }
            this._logPollError('Failed to get VPN status', null);
            return status;
        } catch (e) {
            this._logPollError('Failed to get VPN status', e.message);
            return {connected: false, portal: null, gateway: null};
        }
    }

    /**
     * Get detailed VPN connection information
     * @returns {Promise<Object>}
     */
    async getDetails() {
        const result = await this._executeCommand(['show', '--details'], 5);
        const output = result.stdout + result.stderr;

        if (!output || output.trim().length === 0) {
            throw new Error('No details available');
        }

        const details = {
            connected: false,
            portal: null,
            gateway: null,
            username: null,
            gatewayIp: null,
            assignedIp: null
        };

        if (result.stdout) {
            const lines = result.stdout.split('\n');
            for (const line of lines) {
                const trimmed = line.trim();
                const lowerLine = trimmed.toLowerCase();

                if (lowerLine.includes('status:')) {
                    details.connected = trimmed.split(':')[1]?.trim().toLowerCase() === 'connected';
                }
                if (lowerLine.includes('portal:')) {
                    details.portal = trimmed.split(':')[1]?.trim() || null;
                }
                // Match "Gateway Name:" or "Gateway:"
                if (lowerLine.includes('gateway name:')) {
                    details.gateway = trimmed.split(':')[1]?.trim() || null;
                } else if (
                    lowerLine.includes('gateway:') &&
                    !lowerLine.includes('gateway ip') &&
                    !lowerLine.includes('gateway description')
                ) {
                    details.gateway = trimmed.split(':')[1]?.trim() || null;
                }
                if (lowerLine.includes('user:') || lowerLine.includes('username:')) {
                    details.username = trimmed.split(':')[1]?.trim() || null;
                }
                // Match "Gateway IP Address:" or "Gateway IP:"
                if (lowerLine.includes('gateway ip address:') || lowerLine.includes('gateway ip:')) {
                    details.gatewayIp = trimmed.split(':')[1]?.trim() || null;
                }
                // Match "Assigned IP Address:", "VPN IP:", or "Virtual IP:"
                if (lowerLine.includes('assigned ip address:') || lowerLine.includes('assigned ip:')) {
                    details.assignedIp = trimmed.split(':')[1]?.trim() || null;
                } else if (lowerLine.includes('vpn ip:') || lowerLine.includes('virtual ip:')) {
                    details.assignedIp = trimmed.split(':')[1]?.trim() || null;
                }
            }
        }
        return details;
    }

    async rediscoverNetwork() {
        const result = await this._executeCommand(['rediscover-network'], COMMAND_TIMEOUT_DEFAULT);
        const output = result.stdout + result.stderr;

        if (!result.success && this._isPermissionError(output)) {
            throw new Error(
                'GlobalProtect is running under a different user account. Please run the command as the correct user or restart GlobalProtect.'
            );
        }

        if (
            output.toLowerCase().includes('successful') ||
            output.toLowerCase().includes('success') ||
            output.toLowerCase().includes('complete')
        ) {
            return result.stdout || result.stderr || 'Network rediscovery completed';
        }

        if (!result.success) {
            throw new Error(result.stderr || 'Network rediscovery failed');
        }

        return result.stdout || 'Network rediscovery completed';
    }

    async resubmitHip(retryCount = 0) {
        const result = await this._executeCommand(['resubmit-hip'], COMMAND_TIMEOUT_DEFAULT);
        const output = result.stdout + result.stderr;

        if (!result.success && this._isPermissionError(output)) {
            throw new Error(
                'GlobalProtect is running under a different user account. Please run the command as the correct user or restart GlobalProtect.'
            );
        }

        if (
            output.includes('already established') ||
            output.includes('Unable to establish a new GlobalProtect connection')
        ) {
            if (retryCount < MAX_RETRY_COUNT) {
                await this._delay(RETRY_DELAY_MS);
                return this.resubmitHip(retryCount + 1);
            }
        }

        if (
            output.toLowerCase().includes('successful') ||
            output.toLowerCase().includes('success') ||
            output.toLowerCase().includes('submitted') ||
            output.toLowerCase().includes('complete')
        ) {
            return result.stdout || result.stderr || 'HIP resubmission completed';
        }

        if (output.trim()) {
            return output;
        }

        if (result.stderr && result.stderr.toLowerCase().includes('error')) {
            throw new Error(result.stderr);
        }

        return result.stdout || result.stderr || 'HIP resubmission completed';
    }

    async collectLog() {
        const result = await this._executeCommand(['collect-log'], COMMAND_TIMEOUT_LOG_COLLECTION);
        const output = result.stdout + result.stderr;

        if (!result.success && this._isPermissionError(output)) {
            throw new Error(
                'GlobalProtect is running under a different user account. Please run the command as the correct user or restart GlobalProtect.'
            );
        }

        if (
            output.toLowerCase().includes('complete') ||
            output.toLowerCase().includes('collection complete') ||
            output.includes('.tgz') ||
            output.includes('saved to') ||
            output.includes('support file')
        ) {
            const match = output.match(/saved to (.+\.tgz)/i);
            if (match) {
                return `Logs collected successfully.\nFile: ${match[1]}`;
            }
            return output || 'Log collection completed';
        }

        throw new Error(result.stderr || output || 'Log collection failed');
    }

    async getGateways() {
        try {
            const manualResult = await this._executeCommand(['show', '--manual-gateway'], 5);
            const detailsResult = await this._executeCommand(['show', '--details'], 5);

            const gateways = parseManualGatewayOutput(manualResult.stdout + manualResult.stderr);

            let currentGatewayName = null;
            let currentGatewayAddress = null;
            const detailsLines = (detailsResult.stdout + detailsResult.stderr).split('\n');
            for (const line of detailsLines) {
                const trimmed = line.trim();
                const lowerLine = trimmed.toLowerCase();
                if (lowerLine.startsWith('gateway name:')) {
                    const parts = trimmed.split(':');
                    if (parts.length >= 2) {
                        currentGatewayName = parts.slice(1).join(':').trim();
                    }
                } else if (
                    lowerLine.includes('gateway:') &&
                    !lowerLine.includes('gateway ip') &&
                    !lowerLine.includes('gateway description')
                ) {
                    const parts = trimmed.split(':');
                    if (parts.length >= 2) {
                        currentGatewayAddress = parts.slice(1).join(':').trim();
                    }
                }
            }

            for (const gateway of gateways) {
                gateway.current =
                    currentGatewayName === gateway.name ||
                    currentGatewayName === gateway.address ||
                    currentGatewayAddress === gateway.address;
            }

            this._logPollError('Failed to get gateways', null);
            return gateways;
        } catch (e) {
            this._logPollError('Failed to get gateways', e.message);
            return [];
        }
    }

    async setPreferredGateway(gateway) {
        if (!gateway || typeof gateway !== 'string' || gateway.trim().length === 0) {
            throw new TypeError('Gateway must be a non-empty string');
        }

        const result = await this._executeCommand(
            ['set-preferred-gateway', gateway],
            COMMAND_TIMEOUT_DEFAULT
        );
        const output = result.stdout + result.stderr;

        if (output.toLowerCase().includes('success') || output.toLowerCase().includes('set')) {
            return `Preferred gateway set to ${gateway}`;
        }

        if (!result.success) {
            throw new Error(result.stderr || 'Failed to set preferred gateway');
        }

        return result.stdout || `Preferred gateway set to ${gateway}`;
    }

    async connectToGateway(gateway, statusCallback = null, retryCount = 0, portal = null, username = null) {
        if (!gateway || typeof gateway !== 'string' || gateway.trim().length === 0) {
            throw new TypeError('Gateway address must be a non-empty string');
        }

        if (statusCallback) {
            const message =
                retryCount > 0
                    ? `Retrying gateway connection (attempt ${retryCount + 1})...`
                    : 'Connecting to gateway...';
            statusCallback('connecting', message);
        }

        const args = ['connect', '--gateway', gateway];
        if (portal) {
            args.push('--portal', portal);
        }
        if (username) {
            args.push('--username', username);
        }

        const result = await this._executeCommand(args, COMMAND_TIMEOUT_MFA);
        const output = result.stdout + result.stderr;

        if (
            output.includes('already established') ||
            output.includes('Unable to establish a new GlobalProtect connection')
        ) {
            if (retryCount < MAX_RETRY_COUNT) {
                // Disconnect first before retrying — the daemon still holds the session
                try {
                    await this._executeCommand(['disconnect'], COMMAND_TIMEOUT_DEFAULT);
                } catch (_e) {
                    // Best-effort disconnect before retrying.
                }
                await this._delay(GATEWAY_RETRY_DELAY_MS);
                return this.connectToGateway(gateway, statusCallback, retryCount + 1, portal, username);
            }

            const status = await this.getStatus();
            if (status.connected) {
                return {success: true, message: 'Already connected'};
            }
        }

        const success = output.toLowerCase().includes('connected') || result.success;

        if (statusCallback) {
            statusCallback(
                success ? 'connected' : 'failed',
                success ? 'Connected to gateway' : 'Connection failed'
            );
        }

        return {success: success, message: result.stdout || result.stderr || 'Connected to gateway'};
    }

    /**
     * Wait until VPN is actually disconnected by polling status
     * @param {number} maxAttempts - Maximum poll attempts
     * @returns {Promise<boolean>} True if disconnected within timeout
     */
    async waitForDisconnect(maxAttempts = DISCONNECT_POLL_MAX_ATTEMPTS) {
        for (let i = 0; i < maxAttempts; i++) {
            await this._delay(DISCONNECT_POLL_INTERVAL_MS);

            if (this._cancellable && this._cancellable.is_cancelled()) {
                return false;
            }

            const status = await this.getStatus();
            if (!status.connected) {
                return true;
            }
        }
        return false;
    }

    /**
     * Check if output contains permission/ownership error
     * @param {string} output - Command output
     * @returns {boolean}
     * @private
     */
    _isPermissionError(output) {
        const lowerOutput = output.toLowerCase();
        return PERMISSION_ERROR_PATTERNS.some(pattern => lowerOutput.includes(pattern));
    }

    /**
     * Check if output contains retryable error
     * @param {string} output - Command output
     * @returns {boolean}
     * @private
     */
    _isRetryableError(output) {
        return RETRYABLE_ERROR_PATTERNS.some(pattern => output.includes(pattern));
    }

    /**
     * Execute show command with retry and permission check
     * @param {string} flag - Show command flag (e.g., '--version')
     * @param {string} defaultValue - Default value if empty
     * @param {number} retryCount - Internal retry counter
     * @returns {Promise<string>}
     * @private
     */
    async _executeShowCommand(flag, defaultValue, retryCount = 0) {
        const result = await this._executeCommand(['show', flag], COMMAND_TIMEOUT_SHOW);
        const output = result.stdout + result.stderr;
        const trimmedStdout = (result.stdout || '').trim();

        if (trimmedStdout.length === 0 && this._isPermissionError(output)) {
            throw new Error(PERMISSION_ERROR_MESSAGE);
        }

        if (this._isRetryableError(output) && retryCount < MAX_RETRY_COUNT) {
            await this._delay(RETRY_DELAY_MS);
            return this._executeShowCommand(flag, defaultValue, retryCount + 1);
        }

        return trimmedStdout || defaultValue;
    }

    async getErrors(retryCount = 0) {
        return this._executeShowCommand('--error', 'No errors', retryCount);
    }

    async getHostState() {
        const result = await this._executeCommand(['show', '--host-state'], COMMAND_TIMEOUT_SHOW);
        const output = result.stdout + result.stderr;
        const trimmedStdout = (result.stdout || '').trim();

        // The CLI frequently answers --host-state with the spurious "already
        // established" / "Unable to establish a new GlobalProtect connection"
        // line even when idle. That line also matches the permission patterns
        // ("same user or another user"), so it must not be treated as real
        // host-state text or a permission failure. Report the actual status
        // from show --status instead of the misleading CLI output.
        if (this._isRetryableError(output)) {
            const status = await this.getStatus();
            return status.connected
                ? 'VPN is connected. Detailed host state is unavailable from the GlobalProtect CLI in this state.'
                : 'VPN is not connected. No host state is reported while disconnected.';
        }

        if (trimmedStdout.length === 0 && this._isPermissionError(output)) {
            return PERMISSION_ERROR_MESSAGE;
        }

        if (trimmedStdout.length === 0) {
            return 'No host state information available.\n\nThis may happen when:\n• VPN is not connected\n• GlobalProtect service is not running\n• Host state data is not available';
        }

        return trimmedStdout;
    }

    async getNotifications(retryCount = 0) {
        return this._executeShowCommand('--notifications', 'No notifications', retryCount);
    }

    async getHelp(retryCount = 0) {
        return this._executeShowCommand('--help', 'No help available', retryCount);
    }

    async getVersion(retryCount = 0) {
        return this._executeShowCommand('--version', 'Version unknown', retryCount);
    }

    extractLogFilePath(output) {
        const match = output.match(/saved to (.+\.tgz)/i);
        return match ? match[1] : null;
    }

    /**
     * Abort the command currently running (e.g. a `connect` blocked on browser
     * authentication) so the user's Cancel takes effect immediately instead of
     * waiting for the command timeout. Kills the active subprocess, cancels the
     * in-flight operation and arms a fresh cancellable for subsequent commands.
     */
    cancelCurrentOperation() {
        if (this._activeProc) {
            try {
                this._activeProc.force_exit();
            } catch (e) {
                // Process may have already exited.
            }
            this._activeProc = null;
        }

        if (this._cancellable && !this._cancellable.is_cancelled()) {
            this._cancellable.cancel();
        }

        // Re-arm so the client stays usable after a cancel.
        this._cancellable = new Gio.Cancellable();
    }

    /**
     * Cleanup method - cancel all operations and remove timeouts
     */
    destroy() {
        if (this._cancellable && !this._cancellable.is_cancelled()) {
            this._cancellable.cancel();
        }

        for (const timeoutId of this._timeoutIds) {
            try {
                GLib.source_remove(timeoutId);
            } catch (e) {
                // Source may already be removed.
            }
        }
        this._timeoutIds.clear();
        this._lastLoggedError.clear();

        this._cancellable = null;
    }
}
