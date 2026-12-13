const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const QRCode = require('qrcode');

const {
    default: makeWASocket,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    useMultiFileAuthState
} = require('@whiskeysockets/baileys');

const pino = require('pino');

const memory = require('../../modules/memory');
const { serializeMessage } = require('../../lib/serialize');
const { handleMessage } = require('../../lib/handler');
const cohere = require('../../lib/cohere');
const cohereStyle = require('../../lib/cohere-style');
const { readJson } = require('../../lib/database');
const config = require('../../config');
const { logInfo, logError } = require('../../lib/logger');
const { db } = require('../firebase-admin');

const ACTIVE_STATUSES = new Set([
    'waiting',
    'qr',
    'connecting',
    'connected'
]);

// Same file-naming transformation Baileys uses internally in useMultiFileAuthState
const fixFileName = (file) => file?.replace(/\//g, '__')?.replace(/:/g, '-');

class WhatsAppSessionManager {
    constructor() {
        this.sessions = new Map(); // userId -> Map(numberId -> session)
        this.commandState = null;
        this.creatingSessions = new Set();
        this.manualSendRequests = new Map();

        this.sessionsDir = path.join(
            process.cwd(),
            'database',
            'whatsapp_sessions'
        );

        this.memoryDir = path.join(
            process.cwd(),
            'database',
            'memory',
            'accounts'
        );

        this.MAX_BATCH_SIZE = 400; // Strictly under Firestore 500 limit
        this.SYNC_DEBOUNCE_MS = 1500;

        // Stage 2: Retry control constants
        this.MAX_SYNC_RETRIES = 5;
        this.BASE_RETRY_MS = 2000;
        this.MAX_RETRY_MS = 120000; // 2 minutes max
        this.QUOTA_PAUSE_MS = 30 * 60 * 1000; // 30 minutes
        this.sessionDiscoveryPromise = null;
    }

    setCommandState(appState) {
        this.commandState = appState;
    }

    async init() {
        await fs.ensureDir(this.sessionsDir);
        await fs.ensureDir(this.memoryDir);

        logInfo('WhatsApp multi-number session manager initialized');

        // Auto-restore any previously registered sessions from Firestore
        await this.autoRestoreSessions();
    }

    // ----------------------------------------------------
    // Firestore Path and Safety Helpers
    // ----------------------------------------------------

    getSafeId(id) {
        return encodeURIComponent(String(id || '').trim());
    }

    encodeFilename(filename) {
        return encodeURIComponent(String(filename || '').trim());
    }

    decodeFilename(docId) {
        try {
            return decodeURIComponent(String(docId || ''));
        } catch {
            return String(docId || '');
        }
    }

    getSessionDocRef(userId, numberId) {
        const safeUserId = this.getSafeId(userId);
        const safeNumberId = this.getSafeId(numberId);
        return db
            .collection('whatsapp_sessions')
            .doc(`${safeUserId}_${safeNumberId}`);
    }

    getAuthFilesCollection(userId, numberId) {
        const safeUserId = this.getSafeId(userId);
        const safeNumberId = this.getSafeId(numberId);

        return db
            .collection('whatsapp_auth')
            .doc(safeUserId)
            .collection('numbers')
            .doc(safeNumberId)
            .collection('files');
    }

    isSafeAuthFilename(filename) {
        return (
            typeof filename === 'string' &&
            filename.length > 0 &&
            filename === path.basename(filename) &&
            filename !== '.' &&
            filename !== '..'
        );
    }

    getSafeAuthFilePath(authDir, filename) {
        if (!this.isSafeAuthFilename(filename)) {
            return null;
        }

        const authRoot = path.resolve(authDir);
        const filePath = path.resolve(authRoot, filename);

        if (
            filePath !== authRoot &&
            !filePath.startsWith(`${authRoot}${path.sep}`)
        ) {
            return null;
        }

        return filePath;
    }

    // ----------------------------------------------------
    // Firestore Registry Tracking
    // ----------------------------------------------------

    async updateSessionRegistry(userId, numberId, patch = {}) {
        try {
            const docRef = this.getSessionDocRef(userId, numberId);
            await docRef.set(
                {
                    userId: String(userId),
                    numberId: String(numberId),
                    updatedAt: new Date(),
                    ...patch
                },
                { merge: true }
            );
        } catch (error) {
            logError(
                `Failed to update WhatsApp session registry for ${userId}/${numberId}`,
                error
            );
        }
    }

    async deleteSessionRegistry(userId, numberId) {
        try {
            const docRef = this.getSessionDocRef(userId, numberId);
            await docRef.delete();
        } catch (error) {
            logError(
                `Failed to delete WhatsApp session registry for ${userId}/${numberId}`,
                error
            );
        }
    }

    // ----------------------------------------------------
    // Targeted Dirty File Tracking & Debounced Sync
    // ----------------------------------------------------

    queueDirtyFile(session, filename, action = 'write') {
        if (!session || session.stopping) {
            return;
        }

        if (!session.dirtyFiles) {
            session.dirtyFiles = new Map();
        }

        session.dirtyFiles.set(filename, action);

        // Stage 2: Do not schedule sync while quota is paused — the
        // resume timer in flushSessionDirtyFiles will take care of it.
        if (session.quotaPausedUntil && Date.now() < session.quotaPausedUntil) {
            return;
        }

        if (!session.syncTimer && !session.stopping) {
            session.syncTimer = setTimeout(() => {
                session.syncTimer = null;
                this.flushSessionDirtyFiles(session).catch((error) => {
                    logError(
                        `Error in debounced sync for ${session.userId}/${session.numberId}`,
                        error
                    );
                });
            }, this.SYNC_DEBOUNCE_MS);
        }
    }

    /**
     * Detects whether a Firestore error is a quota/resource exhaustion
     * error that should NOT be retried quickly (daily cap, not a
     * transient network glitch).
     */
    isQuotaExhaustedError(error) {
        if (!error) {
            return false;
        }
        // gRPC status code 8 = RESOURCE_EXHAUSTED
        if (error.code === 8) {
            return true;
        }
        const message = String(error.message || '');
        return (
            /RESOURCE_EXHAUSTED/i.test(message) ||
            /quota.?exceeded/i.test(message)
        );
    }

    async flushSessionDirtyFiles(session, { force = false } = {}) {
        if (!session || (!force && session.stopping) || session.isSyncing) {
            return;
        }

        if (!session.dirtyFiles || session.dirtyFiles.size === 0) {
            return;
        }

        // Stage 2: Respect quota pause unless forced (shutdown flush)
        if (
            !force &&
            session.quotaPausedUntil &&
            Date.now() < session.quotaPausedUntil
        ) {
            return;
        }

        session.isSyncing = true;

        try {
            while (session.dirtyFiles && session.dirtyFiles.size > 0) {
                if (!force && session.stopping) {
                    session.dirtyFiles.clear();
                    break;
                }

                const pending = Array.from(session.dirtyFiles.entries());
                session.dirtyFiles.clear();

                const operations = [];

                for (const [filename, action] of pending) {
                    if (!this.isSafeAuthFilename(filename)) {
                        continue;
                    }

                    const filePath = this.getSafeAuthFilePath(
                        session.authDir,
                        filename
                    );

                    if (!filePath) {
                        continue;
                    }

                    if (action === 'delete') {
                        operations.push({ filename, action: 'delete' });
                    } else {
                        try {
                            if (await fs.pathExists(filePath)) {
                                const contents = await fs.readFile(
                                    filePath,
                                    'utf8'
                                );
                                operations.push({
                                    filename,
                                    action: 'write',
                                    contents
                                });
                            } else {
                                operations.push({
                                    filename,
                                    action: 'delete'
                                });
                            }
                        } catch (readError) {
                            logError(
                                `Failed to read auth file ${filename} for ${session.userId}/${session.numberId}`,
                                readError
                            );
                        }
                    }
                }

                if (operations.length === 0) {
                    continue;
                }

                const collection = this.getAuthFilesCollection(
                    session.userId,
                    session.numberId
                );

                for (
                    let i = 0;
                    i < operations.length;
                    i += this.MAX_BATCH_SIZE
                ) {
                    const chunk = operations.slice(
                        i,
                        i + this.MAX_BATCH_SIZE
                    );
                    const batch = db.batch();

                    for (const op of chunk) {
                        const docRef = collection.doc(
                            this.encodeFilename(op.filename)
                        );

                        if (op.action === 'write') {
                            batch.set(docRef, {
                                originalFilename: op.filename,
                                contents: op.contents,
                                updatedAt: new Date()
                            });
                        } else {
                            batch.delete(docRef);
                        }
                    }

                    try {
                        await batch.commit();
                        // Reset retry counter on success
                        session.syncRetryCount = 0;
                    } catch (commitError) {
                        logError(
                            `Firestore batch write failed for ${session.userId}/${session.numberId} (${chunk.length} items)`,
                            commitError
                        );

                        // Retain uncommitted operations in dirty queue
                        for (const failedOp of chunk) {
                            session.dirtyFiles.set(
                                failedOp.filename,
                                failedOp.action
                            );
                        }

                        // Also retain any remaining unprocessed chunks
                        for (
                            let j = i + this.MAX_BATCH_SIZE;
                            j < operations.length;
                            j++
                        ) {
                            const remainingOp = operations[j];
                            if (remainingOp) {
                                session.dirtyFiles.set(
                                    remainingOp.filename,
                                    remainingOp.action
                                );
                            }
                        }

                        // Stage 2: Quota exhaustion → long pause, not infinite 5s retry
                        if (this.isQuotaExhaustedError(commitError)) {
                            session.quotaPausedUntil = Date.now() + this.QUOTA_PAUSE_MS;
                            logError(
                                `Firestore quota exhausted for ${session.userId}/${session.numberId}. ` +
                                `Pausing sync for ${this.QUOTA_PAUSE_MS / 60000} minutes. ` +
                                `${session.dirtyFiles.size} pending file(s) preserved for later sync.`
                            );

                            // Replace any pending debounce/retry timer so it
                            // cannot fire during the quota pause and consume
                            // the only scheduled resume attempt.
                            if (session.syncTimer) {
                                clearTimeout(session.syncTimer);
                                session.syncTimer = null;
                            }

                            if (!session.stopping) {
                                session.syncTimer = setTimeout(() => {
                                    session.syncTimer = null;
                                    session.quotaPausedUntil = null;
                                    logInfo(
                                        `Resuming Firestore sync for ${session.userId}/${session.numberId} ` +
                                        `after quota pause (${session.dirtyFiles?.size || 0} pending)`
                                    );
                                    this.flushSessionDirtyFiles(session).catch((error) => {
                                        logError(
                                            `Error in post-quota-pause sync for ${session.userId}/${session.numberId}`,
                                            error
                                        );
                                    });
                                }, this.QUOTA_PAUSE_MS);
                            }
                            break;
                        }

                        // Stage 2: Transient error → bounded exponential backoff with jitter
                        if (!session.syncRetryCount) {
                            session.syncRetryCount = 0;
                        }
                        session.syncRetryCount += 1;

                        if (session.syncRetryCount > this.MAX_SYNC_RETRIES) {
                            logError(
                                `Max retries (${this.MAX_SYNC_RETRIES}) exceeded for ${session.userId}/${session.numberId}. ` +
                                `${session.dirtyFiles.size} pending file(s) preserved; retrying after the maximum backoff.`
                            );
                            session.syncRetryCount = 0;
                            // Keep pending writes queued and periodically retry without
                            // allowing a rapid failure loop.
                            if (!session.syncTimer && !session.stopping) {
                                session.syncTimer = setTimeout(() => {
                                    session.syncTimer = null;
                                    this.flushSessionDirtyFiles(session).catch((error) => {
                                        logError(
                                            `Error in deferred sync for ${session.userId}/${session.numberId}`,
                                            error
                                        );
                                    });
                                }, this.MAX_RETRY_MS);
                            }
                            break;
                        }

                        const baseDelay = Math.min(
                            this.BASE_RETRY_MS * Math.pow(2, session.syncRetryCount - 1),
                            this.MAX_RETRY_MS
                        );
                        // Add jitter: 50-150% of base delay
                        const jitter = 0.5 + Math.random();
                        const retryDelay = Math.round(baseDelay * jitter);

                        if (!session.syncTimer && !session.stopping) {
                            session.syncTimer = setTimeout(() => {
                                session.syncTimer = null;
                                this.flushSessionDirtyFiles(session).catch((error) => {
                                    logError(
                                        `Error in retry sync for ${session.userId}/${session.numberId}`,
                                        error
                                    );
                                });
                            }, retryDelay);
                        }
                        break;
                    }
                }
            }
        } catch (error) {
            logError(
                `Sync flush error for ${session.userId}/${session.numberId}`,
                error
            );
        } finally {
            session.isSyncing = false;
        }
    }

    async flushAllPendingSync() {
        const promises = [];

        for (const sessions of this.sessions.values()) {
            for (const session of sessions.values()) {
                if (session.syncTimer) {
                    clearTimeout(session.syncTimer);
                    session.syncTimer = null;
                }
                promises.push(
                    this.flushSessionDirtyFiles(session, { force: true }).catch((err) =>
                        logError(
                            `Shutdown flush error for ${session.userId}/${session.numberId}`,
                            err
                        )
                    )
                );
            }
        }

        await Promise.allSettled(promises);
    }

    // ----------------------------------------------------
    // Stage 1: Local Auth State Verification
    // ----------------------------------------------------

    isSerializedBuffer(value) {
        return (
            value?.type === 'Buffer' &&
            typeof value.data === 'string' &&
            value.data.length > 0 &&
            /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                value.data
            ) &&
            Buffer.from(value.data, 'base64').length > 0
        );
    }

    isBaileysKeyPair(value) {
        return (
            this.isSerializedBuffer(value?.public) &&
            this.isSerializedBuffer(value?.private)
        );
    }

    isValidRegisteredAuthCreds(creds) {
        return Boolean(
            creds?.registered &&
            creds?.account &&
            typeof creds?.me?.id === 'string' &&
            creds.me.id &&
            Number.isInteger(creds.registrationId) &&
            this.isBaileysKeyPair(creds.noiseKey) &&
            this.isBaileysKeyPair(creds.signedIdentityKey) &&
            this.isBaileysKeyPair(creds.signedPreKey?.keyPair) &&
            this.isSerializedBuffer(creds.signedPreKey?.signature)
        );
    }

    isValidBaileysKeyFile(filename, value) {
        const keyMatch = filename.match(
            /^(pre-key|session|app-state-sync-key)-(.+)\.json$/
        );
        if (!keyMatch) {
            return false;
        }

        if (keyMatch[1] === 'pre-key') {
            return this.isBaileysKeyPair(value);
        }
        if (keyMatch[1] === 'session') {
            return this.isSerializedBuffer(value);
        }
        return this.isSerializedBuffer(value?.keyData);
    }

    /**
     * Checks whether a local auth directory contains a complete,
     * usable Baileys authentication state (creds.json with
     * registered flag, account object, AND at least one Signal
     * encryption key file). A single creds.json alone is NOT
     * enough — Baileys also needs pre-keys, session keys, and
     * app-state-sync-keys to reconnect without re-pairing.
     *
     * Returns true ONLY when all three conditions are met,
     * meaning a Firestore restore can be safely skipped.
     */
    async hasCompleteLocalAuth(authDir) {
        try {
            const credsPath = path.join(authDir, 'creds.json');
            if (!(await fs.pathExists(credsPath))) {
                return false;
            }

            let creds;
            try {
                creds = await fs.readJson(credsPath);
            } catch {
                return false;
            }

            // Require the core Baileys credentials, not just a registered
            // flag that could survive a partial or malformed local write.
            if (!this.isValidRegisteredAuthCreds(creds)) {
                return false;
            }

            const entries = await fs.readdir(authDir);
            for (const filename of entries) {
                if (!/^(pre-key|session|app-state-sync-key)-(.+)\.json$/.test(filename)) {
                    continue;
                }

                let keyData;
                try {
                    keyData = await fs.readJson(path.join(authDir, filename));
                } catch {
                    continue;
                }

                if (this.isValidBaileysKeyFile(filename, keyData)) {
                    return true;
                }
            }

            return false;
        } catch {
            return false;
        }
    }

    // ----------------------------------------------------
    // Restore & Cleanup Helpers
    // ----------------------------------------------------

    async restoreAuthFiles(session) {
        try {
            await fs.ensureDir(session.authDir);

            const snapshot = await this.getAuthFilesCollection(
                session.userId,
                session.numberId
            ).get();

            if (snapshot.empty) {
                return;
            }

            let localCredsAreRegistered = false;
            try {
                const localCreds = await fs.readJson(
                    path.join(session.authDir, 'creds.json')
                );
                localCredsAreRegistered =
                    this.isValidRegisteredAuthCreds(localCreds);
            } catch {}

            for (const document of snapshot.docs) {
                const data = document.data();
                const filename =
                    data?.originalFilename ||
                    this.decodeFilename(document.id);

                const filePath = this.getSafeAuthFilePath(
                    session.authDir,
                    filename
                );
                const contents = data?.contents;

                if (!filePath || typeof contents !== 'string') {
                    continue;
                }

                const fileExists = await fs.pathExists(filePath);
                if (fileExists) {
                    if (filename === 'creds.json' && localCredsAreRegistered) {
                        continue;
                    }

                    if (filename !== 'creds.json') {
                        try {
                            const localContents = await fs.readJson(filePath);
                            if (
                                !/^(pre-key|session|app-state-sync-key)-(.+)\.json$/.test(filename) ||
                                this.isValidBaileysKeyFile(filename, localContents)
                            ) {
                                continue;
                            }
                        } catch {}
                    }
                }

                await fs.writeFile(filePath, contents, 'utf8');
            }

            logInfo(
                `Restored ${snapshot.size} WhatsApp auth file(s) from Firestore for ${session.userId}/${session.numberId}`
            );
        } catch (error) {
            logError(
                `Failed to restore WhatsApp auth files for ${session.userId}/${session.numberId}`,
                error
            );
        }
    }

    async deletePersistedAuthFiles(session) {
        try {
            const collection = this.getAuthFilesCollection(
                session.userId,
                session.numberId
            );
            const snapshot = await collection.get();

            if (snapshot.empty) {
                return;
            }

            for (
                let i = 0;
                i < snapshot.docs.length;
                i += this.MAX_BATCH_SIZE
            ) {
                const chunk = snapshot.docs.slice(
                    i,
                    i + this.MAX_BATCH_SIZE
                );
                const batch = db.batch();

                for (const document of chunk) {
                    batch.delete(document.ref);
                }

                await batch.commit();
            }

            logInfo(
                `Deleted ${snapshot.size} persisted WhatsApp auth file(s) for ${session.userId}/${session.numberId}`
            );
        } catch (error) {
            logError(
                `Failed to delete persisted WhatsApp auth files for ${session.userId}/${session.numberId}`,
                error
            );
        }
    }

    async autoRestoreSessions() {
        try {
            logInfo('Checking Firestore for existing registered WhatsApp sessions...');
            if (!this.sessionDiscoveryPromise) {
                this.sessionDiscoveryPromise = db
                    .collection('whatsapp_sessions')
                    .where('registered', '==', true)
                    .get()
                    .catch((error) => {
                        this.sessionDiscoveryPromise = null;
                        throw error;
                    });
            }

            const snapshot = await this.sessionDiscoveryPromise;

            if (snapshot.empty) {
                logInfo('No registered WhatsApp sessions found in Firestore.');
                return;
            }

            logInfo(
                `Found ${snapshot.size} registered WhatsApp session(s) in Firestore. Auto-restoring...`
            );

            for (const document of snapshot.docs) {
                const data = document.data();
                const userId = data?.userId;
                const numberId = data?.numberId;

                if (!userId || !numberId || data.status === 'logged_out') {
                    continue;
                }

                logInfo(
                    `Auto-restoring WhatsApp session for user ${userId} (number: ${data.number || numberId})...`
                );

                try {
                    await this.createSession(userId, numberId, {
                        isAutoRestore: true,
                        lastConnectedAt: data.lastConnectedAt?.toDate?.() || data.lastConnectedAt || null
                    });
                } catch (sessionError) {
                    logError(
                        `Failed to auto-restore session ${userId}/${numberId}`,
                        sessionError
                    );
                }
            }
        } catch (error) {
            logError(
                'Failed to query registered WhatsApp sessions from Firestore',
                error
            );
        }
    }

    // ----------------------------------------------------
    // Session State Queries
    // ----------------------------------------------------

    getUserSessions(userId) {
        userId = String(userId);

        if (!this.sessions.has(userId)) {
            this.sessions.set(userId, new Map());
        }

        return this.sessions.get(userId);
    }

    getSession(userId, numberId = 'default') {
        userId = String(userId);
        numberId = String(numberId);

        return (
            this.sessions.get(userId)?.get(numberId) ||
            null
        );
    }

    async sendManualMessage(userId, numberId, { chat, text, idempotencyKey, quotedMessage }) {
        userId = String(userId);
        numberId = String(numberId);
        if (typeof chat !== 'string' || !/^[A-Za-z0-9._:-]{3,128}@(s\.whatsapp\.net|lid|g\.us)$/.test(chat)) {
            const error = new Error('A valid WhatsApp conversation is required.');
            error.statusCode = 400;
            throw error;
        }
        if (typeof text !== 'string' || !text.trim() || text.length > 4000) {
            const error = new Error('Message must contain 1 to 4000 characters.');
            error.statusCode = 400;
            throw error;
        }
        if (typeof idempotencyKey !== 'string' ||
            !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
            const error = new Error('A valid send request ID is required.');
            error.statusCode = 400;
            throw error;
        }

        const requestKey = JSON.stringify([userId, numberId, idempotencyKey]);
        const signature = crypto.createHash('sha256')
            .update(JSON.stringify([chat, text]))
            .digest('hex');
        const previous = this.manualSendRequests.get(requestKey);
        if (previous) {
            if (previous.signature !== signature) {
                const error = new Error('Send request ID was already used with different message data.');
                error.statusCode = 409;
                throw error;
            }
            return previous.promise;
        }

        const operation = (async () => {
            const session = this.getSession(userId, numberId);
            const socket = session?.socket;
            const connected = session?.status === 'connected' &&
                socket?.user?.id &&
                (socket.ws?.readyState === 1 || socket.ws?.isOpen === true);
            if (!connected || session.stopping) {
                const error = new Error('The selected WhatsApp number is disconnected.');
                error.statusCode = 503;
                throw error;
            }

            const fingerprint = crypto.createHash('sha256')
                .update(`${chat}\u0000${text}`)
                .digest('hex');
            const now = Date.now();
            for (const [key, expiresAt] of session.manualOutgoingFingerprints || []) {
                if (expiresAt <= now) session.manualOutgoingFingerprints.delete(key);
            }
            for (const [id, record] of session.manualOutgoingIds || []) {
                if (record.expiresAt <= now) session.manualOutgoingIds.delete(id);
            }
            if (!session.manualOutgoingFingerprints) session.manualOutgoingFingerprints = new Map();
            if (!session.manualOutgoingIds) session.manualOutgoingIds = new Map();
            session.manualOutgoingFingerprints.set(fingerprint, now + 30000);
            let sent;
            try {
                sent = await socket.sendMessage(
                    chat,
                    { text },
                    quotedMessage ? { quoted: quotedMessage } : undefined
                );
            } catch (cause) {
                session.manualOutgoingFingerprints.delete(fingerprint);
                const error = new Error('WhatsApp could not send this message.');
                error.statusCode = 502;
                error.cause = cause;
                throw error;
            }
            const messageId = sent?.key?.id;
            if (typeof messageId !== 'string' || !messageId) {
                const error = new Error('WhatsApp returned no message ID; delivery could not be confirmed.');
                error.statusCode = 502;
                throw error;
            }
            session.manualOutgoingIds.set(messageId, {
                fingerprint,
                expiresAt: Date.now() + 30000
            });

            const raw = {
                ...(sent || {}),
                key: {
                    ...(sent?.key || {}),
                    remoteJid: chat,
                    id: messageId,
                    fromMe: true
                },
                message: sent?.message || { conversation: text },
                messageTimestamp: sent?.messageTimestamp || Math.floor(Date.now() / 1000)
            };
            let archived = false;
            const serialized = serializeMessage(socket, raw);
            if (serialized && session.memory?.observe) {
                serialized.userId = userId;
                serialized.numberId = numberId;
                try {
                    await session.memory.observe(socket, serialized);
                    const persistedMessages = await session.memory.storage?.getUserMessages(
                        serialized.sender,
                        10000
                    );
                    archived = Array.isArray(persistedMessages) &&
                        persistedMessages.some((message) => message.id === messageId);
                } catch (error) {
                    logError('WhatsApp sent a message but archive confirmation failed', error);
                }
            } else {
                logError(
                    'WhatsApp sent a message but no archive observer or serialized record is available'
                );
            }
            return {
                status: 'sent',
                messageId,
                chat,
                text,
                sentAt: Date.now(),
                archived,
                warning: archived ? null : 'WhatsApp sent the message; its archive record is not confirmed yet.'
            };
        })();
        this.manualSendRequests.set(requestKey, { signature, promise: operation });
        while (this.manualSendRequests.size > 2000) {
            this.manualSendRequests.delete(this.manualSendRequests.keys().next().value);
        }
        return operation;
    }

    async sendAutomaticReply(userId, numberId, { chat, text, sourceMessageId, quotedMessage }) {
        if (typeof sourceMessageId !== 'string' || !sourceMessageId) {
            const error = new Error('An incoming message ID is required for an automatic reply.');
            error.statusCode = 400;
            throw error;
        }
        const idempotencyKey = `auto-${crypto.createHash('sha256')
            .update(JSON.stringify([String(numberId), chat, sourceMessageId]))
            .digest('hex')}`;
        return this.sendManualMessage(userId, numberId, {
            chat,
            text,
            idempotencyKey,
            quotedMessage
        });
    }

    getSessionStatus(userId, numberId = 'default') {
        const session = this.getSession(userId, numberId);

        if (!session) {
            return {
                exists: false,
                numberId: String(numberId),
                status: 'disconnected',
                connected: false,
                number: null,
                qr: null,
                lastConnectedAt: null,
                reconnecting: false
            };
        }

        return {
            exists: true,
            numberId: session.numberId,
            status: session.status,
            connected: session.status === 'connected',
            number: session.number || null,
            qr: session.qr || null,
            lastConnectedAt: session.lastConnectedAt || null,
            reconnecting: ['connecting', 'waiting', 'qr'].includes(session.status)
        };
    }

    getAllSessionStatuses(userId) {
        const sessions = this.getUserSessions(userId);

        return Array.from(sessions.values()).map((session) => ({
            numberId: session.numberId,
            status: session.status,
            connected: session.status === 'connected',
            number: session.number || null,
            qr: session.qr || null,
            lastConnectedAt: session.lastConnectedAt || null,
            reconnecting: ['connecting', 'waiting', 'qr'].includes(session.status)
        }));
    }

    async resolveWaVersion() {
        try {
            const result = await fetchLatestBaileysVersion();

            if (result?.version) {
                logInfo(
                    'Using Baileys WhatsApp Web version ' +
                    result.version.join('.')
                );

                return result.version;
            }
        } catch (error) {
            logError(
                'Failed to fetch Baileys WhatsApp Web version',
                error
            );
        }

        return undefined;
    }

    async sanitizeIncompleteAuth(authDir) {
        const credsPath = path.join(authDir, 'creds.json');

        if (!(await fs.pathExists(credsPath))) {
            return false;
        }

        let creds;

        try {
            creds = await fs.readJson(credsPath);
        } catch (error) {
            logError(
                'Unreadable web WhatsApp creds file; preserving local auth files',
                error
            );

            return true;
        }

        const hasMe = Boolean(creds?.me?.id);
        const hasAccount = Boolean(creds?.account);
        const incomplete = hasMe && !hasAccount;

        if (!incomplete) {
            return false;
        }

        logInfo(
            `Preserving incomplete WhatsApp auth state for Firestore recovery: ${authDir}`
        );

        return true;
    }

    async clearAuthDir(authDir) {
        await fs.ensureDir(authDir);
        await fs.emptyDir(authDir);
    }

    async destroySocket(session, { logout = false } = {}) {
        if (!session?.socket) {
            return;
        }

        const socket = session.socket;
        cohere.cancelPendingReplies(JSON.stringify([
            'web',
            session.userId,
            session.numberId
        ]));
        session.socket = null;

        try {
            socket.ev.removeAllListeners('connection.update');
            socket.ev.removeAllListeners('creds.update');
            socket.ev.removeAllListeners('messages.upsert');
        } catch {}

        try {
            if (logout) {
                await socket.logout();
            } else {
                await socket.ws?.close();
            }
        } catch {}
    }

    scheduleReconnect(userId, numberId, delayMs = 3000) {
        const session = this.getSession(userId, numberId);

        if (!session || session.stopping) {
            return;
        }

        if (session.reconnectTimer) {
            clearTimeout(session.reconnectTimer);
        }

        session.status = 'connecting';
        session.qr = null;

        session.reconnectTimer = setTimeout(() => {
            session.reconnectTimer = null;

            this.connectSession(userId, numberId).catch((error) => {
                logError(
                    `Failed to reconnect WhatsApp session for ${userId}/${numberId}`,
                    error
                );
            });
        }, delayMs);
    }

    async connectSession(userId, numberId) {
        userId = String(userId);
        numberId = String(numberId);

        const session = this.getSession(userId, numberId);

        if (!session || session.stopping) {
            return null;
        }

        await this.destroySocket(session);

        // Stage 1: Only restore from Firestore when the local auth
        // directory is missing, empty, or incomplete. During ordinary
        // reconnects the local files are already on disk and valid —
        // re-reading thousands of documents from Firestore would waste
        // the daily read quota for nothing.
        const localAuthComplete = await this.hasCompleteLocalAuth(session.authDir);
        if (localAuthComplete) {
            logInfo(
                `Local auth state is complete for ${userId}/${numberId}; ` +
                'skipping Firestore restore (quota-safe reconnect)'
            );
        } else {
            logInfo(
                `Local auth state is missing or incomplete for ${userId}/${numberId}; ` +
                'restoring from Firestore'
            );
            await this.restoreAuthFiles(session);
        }

        // 2. Sanitize incomplete auth AFTER restore has written files to disk
        await this.sanitizeIncompleteAuth(session.authDir);

        // 3. Initialize useMultiFileAuthState with completely restored and sanitized files
        const { state, saveCreds } = await useMultiFileAuthState(
            session.authDir
        );

        // Wrap saveCreds to queue creds.json into dirty sync
        session.saveCreds = async (...args) => {
            const result = await saveCreds(...args);
            this.queueDirtyFile(session, 'creds.json', 'write');
            return result;
        };

        // Wrap state.keys.set to track specific dirty keys using Baileys' exact fixFileName
        const originalKeysSet = state.keys.set.bind(state.keys);
        state.keys.set = async (data) => {
            const result = await originalKeysSet(data);
            if (data && typeof data === 'object') {
                for (const category in data) {
                    for (const id in data[category]) {
                        const value = data[category][id];
                        const filename = fixFileName(`${category}-${id}.json`);
                        this.queueDirtyFile(
                            session,
                            filename,
                            value ? 'write' : 'delete'
                        );
                    }
                }
            }
            return result;
        };

        session.registered = Boolean(state.creds?.registered);
        session.status = session.registered ? 'connecting' : 'waiting';
        session.qr = null;

        // Update registry with evaluated registration status
        await this.updateSessionRegistry(userId, numberId, {
            status: session.status,
            registered: session.registered
        });

        const version = await this.resolveWaVersion();

        const logger = pino({
            level: process.env.WEB_WA_LOG_LEVEL || 'warn'
        });

        const sock = makeWASocket({
            version,
            logger,
            browser: Browsers.windows('Chrome'),
            printQRInTerminal: false,
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            }
        });

        session.socket = sock;
        const cohereScope = JSON.stringify(['web', userId, numberId]);
        cohereStyle.installSocket(sock, cohereScope);

        sock.ev.on('creds.update', session.saveCreds);

        sock.ev.on('connection.update', async (update) => {
            await this.handleConnectionUpdate(
                userId,
                numberId,
                session,
                sock,
                update
            );
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (session.socket !== sock || session.stopping) {
                return;
            }

            if (type === 'append') {
                for (const raw of messages) {
                    if (!raw.key?.fromMe) continue;
                    const message = serializeMessage(sock, raw);
                    if (!message) continue;
                    void cohereStyle.observeMessage(sock, message, cohereScope).catch((error) => {
                        logInfo(`[COHERE STYLE] owner message learning failed (${error.name || 'Error'})`);
                    });
                }
                return;
            }
            if (type !== 'notify') return;

            for (const raw of messages) {
                try {
                    if (
                        session.socket !== sock ||
                        session.stopping
                    ) {
                        return;
                    }

                    const message = serializeMessage(sock, raw);

                    if (!message) {
                        continue;
                    }

                    void cohereStyle.observeMessage(sock, message, cohereScope).catch((error) => {
                        logInfo(`[COHERE STYLE] owner message learning failed (${error.name || 'Error'})`);
                    });

                    message.userId = userId;
                    message.numberId = numberId;

                    logInfo(
                        `[WEB WA MESSAGE] userId=${userId} ` +
                        `numberId=${numberId} jid=${message.chat}`
                    );

                    await session.memory.observe(sock, message);

                    if (message.fromMe && this.isManualComposerEcho(session, message)) {
                        continue;
                    }

                    if (
                        session.socket !== sock ||
                        session.stopping
                    ) {
                        return;
                    }

                    if (!this.commandState) {
                        logError(
                            `[WEB WA HANDLER] command state unavailable ` +
                            `for userId=${userId} numberId=${numberId}`
                        );
                        continue;
                    }

                    logInfo(
                        `[WEB WA HANDLER] processing message ` +
                        `userId=${userId} numberId=${numberId}`
                    );

                    const prefix = String(
                        readJson('settings.json').prefix || config.prefix
                    );
                    const commandName = message.text.startsWith(prefix)
                        ? message.text
                            .slice(prefix.length)
                            .trim()
                            .split(/\s+/)[0]
                            .toLowerCase()
                        : '';

                    if (commandName) {
                        logInfo(
                            `[WEB WA COMMAND] command=${commandName} ` +
                            `userId=${userId} numberId=${numberId}`
                        );
                    }

                    await handleMessage(sock, message, this.commandState);

                    logInfo(
                        `[WEB WA REPLY] handler completed ` +
                        `userId=${userId} numberId=${numberId}`
                    );

                    let replySegment = 0;
                    void cohere.replyToIncoming(sock, message, {
                        scope: cohereScope,
                        isCurrent: () => session.socket === sock && !session.stopping,
                        sendMessage: (chat, content, options) => this.sendAutomaticReply(
                            userId,
                            numberId,
                            {
                                chat,
                                text: content.text,
                                sourceMessageId: message.id
                                    ? `${message.id}:${replySegment++}`
                                    : '',
                                quotedMessage: options && options.quoted
                            }
                        )
                    });
                } catch (error) {
                    logError(
                        `Message handling error for web user ${userId}/${numberId}`,
                        error
                    );
                }
            }
        });

        // Queue creds.json initially
        this.queueDirtyFile(session, 'creds.json', 'write');

        return session;
    }

    isManualComposerEcho(session, message) {
        const now = Date.now();
        for (const [key, expiresAt] of session.manualOutgoingFingerprints || []) {
            if (expiresAt <= now) session.manualOutgoingFingerprints.delete(key);
        }
        for (const [id, record] of session.manualOutgoingIds || []) {
            if (record.expiresAt <= now) session.manualOutgoingIds.delete(id);
        }
        const byId = session.manualOutgoingIds?.get(message.id);
        if (byId) {
            session.manualOutgoingIds.delete(message.id);
            session.manualOutgoingFingerprints.delete(byId.fingerprint);
            return true;
        }
        const fingerprint = crypto.createHash('sha256')
            .update(`${message.chat}\u0000${message.text || ''}`)
            .digest('hex');
        if (!session.manualOutgoingFingerprints?.has(fingerprint)) return false;
        session.manualOutgoingFingerprints.delete(fingerprint);
        return true;
    }

    async handleConnectionUpdate(
        userId,
        numberId,
        session,
        sock,
        update
    ) {
        if (session.socket !== sock && !session.stopping) {
            return;
        }

        const { connection, lastDisconnect, qr, isNewLogin } = update;

        if (isNewLogin) {
            session.status = 'connecting';
            session.qr = null;

            logInfo(
                `WhatsApp pairing completed for ${userId}/${numberId}`
            );

            await this.updateSessionRegistry(userId, numberId, {
                status: 'connecting'
            });
        }

        if (qr) {
            try {
                session.qr = await QRCode.toDataURL(qr);
                session.status = 'qr';

                logInfo(
                    `QR generated for WhatsApp ${userId}/${numberId}`
                );

                await this.updateSessionRegistry(userId, numberId, {
                    status: 'qr'
                });
            } catch (error) {
                logError(
                    `Failed to generate QR for ${userId}/${numberId}`,
                    error
                );
            }
        }

        if (connection === 'connecting') {
            session.status = 'connecting';
            await this.updateSessionRegistry(userId, numberId, {
                status: 'connecting'
            });
        }

        if (connection === 'open') {
            session.status = 'connected';
            session.registered = true;
            session.qr = null;
            session.hadSuccessfulConnection = true;
            session.lastConnectedAt = new Date();

            session.number =
                sock.user?.id
                    ?.split(':')[0]
                    ?.split('@')[0] || null;

            logInfo(
                `WhatsApp ${session.number || numberId} connected for web user ${userId}`
            );

            await this.updateSessionRegistry(userId, numberId, {
                status: 'connected',
                registered: true,
                number: session.number,
                lastConnectedAt: new Date()
            });

            // Immediately flush initial authenticated state to Firestore
            await this.flushSessionDirtyFiles(session);
            return;
        }

        if (connection !== 'close') {
            return;
        }

        cohere.cancelPendingReplies(JSON.stringify(['web', userId, numberId]));
        session.qr = null;

        if (session.stopping) {
            session.status = 'disconnected';
            return;
        }

        const statusCode =
            lastDisconnect?.error?.output?.statusCode ||
            lastDisconnect?.error?.statusCode;

        const disconnectMessage =
            lastDisconnect?.error?.message || 'unknown';

        logError(
            `WhatsApp session closed for ${userId}/${numberId}. ` +
            `Code: ${statusCode || 'unknown'}. ` +
            `Message: ${disconnectMessage}`
        );

        if (statusCode === DisconnectReason.restartRequired) {
            this.scheduleReconnect(userId, numberId, 1500);
            return;
        }

        if (
            statusCode === DisconnectReason.loggedOut &&
            !session.hadSuccessfulConnection
        ) {
            session.status = 'waiting';

            await this.destroySocket(session);
            await this.clearAuthDir(session.authDir);

            this.scheduleReconnect(userId, numberId, 2000);
            return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
            session.status = 'logged_out';
            session.registered = false;

            await this.updateSessionRegistry(userId, numberId, {
                status: 'logged_out',
                registered: false
            });

            await this.destroySocket(session);
            await this.clearAuthDir(session.authDir);

            logInfo(`WhatsApp ${userId}/${numberId} logged out`);
            return;
        }

        if (
            statusCode === DisconnectReason.connectionClosed ||
            statusCode === DisconnectReason.connectionLost ||
            statusCode === DisconnectReason.timedOut ||
            statusCode === DisconnectReason.unavailable
        ) {
            session.status = 'connecting';
            await this.updateSessionRegistry(userId, numberId, {
                status: 'connecting'
            });

            this.scheduleReconnect(userId, numberId, 3000);
            return;
        }

        if (
            statusCode === DisconnectReason.badSession ||
            statusCode === DisconnectReason.forbidden
        ) {
            session.status = 'logged_out';
            session.registered = false;

            await this.updateSessionRegistry(userId, numberId, {
                status: 'logged_out',
                registered: false
            });

            await this.destroySocket(session);
            await this.clearAuthDir(session.authDir);
            return;
        }

        session.status = 'disconnected';
        await this.updateSessionRegistry(userId, numberId, {
            status: 'disconnected'
        });
    }

    async createSession(userId, numberId = 'default', {
        isAutoRestore = false,
        lastConnectedAt = null
    } = {}) {
        userId = String(userId);
        numberId = String(numberId);

        const sessions = this.getUserSessions(userId);
        const existing = sessions.get(numberId);

        if (existing) {
            if (ACTIVE_STATUSES.has(existing.status)) {
                return existing;
            }

            if (existing.status === 'logged_out') {
                await this.destroySocket(existing);
                await this.clearAuthDir(existing.authDir);
                sessions.delete(numberId);
            } else if (existing.status === 'disconnected') {
                await this.destroySocket(existing);
                sessions.delete(numberId);
            }
        }

        const creationKey = `${userId}:${numberId}`;

        if (this.creatingSessions.has(creationKey)) {
            return sessions.get(numberId) || null;
        }

        this.creatingSessions.add(creationKey);

        try {
            const sessionDir = path.join(
                this.sessionsDir,
                userId,
                numberId
            );

            const authDir = path.join(sessionDir, 'auth');
            const accountMemoryDir = path.join(
                this.memoryDir,
                userId,
                numberId
            );

            await fs.ensureDir(authDir);
            await fs.ensureDir(accountMemoryDir);

            const accountMemory = memory.createInstance({
                baseDir: accountMemoryDir,
                accountIdentity: {
                    ownerId: userId,
                    kind: 'website',
                    numberId
                }
            });

            await accountMemory.init();

            const session = {
                userId,
                numberId,

                status: isAutoRestore ? 'connecting' : 'waiting',
                registered: Boolean(isAutoRestore),
                stopping: false,
                hadSuccessfulConnection: false,
                lastConnectedAt: lastConnectedAt ? new Date(lastConnectedAt) : null,
                manualOutgoingFingerprints: new Map(),
                manualOutgoingIds: new Map(),

                number: null,
                qr: null,
                socket: null,

                memory: accountMemory,
                authDir,

                saveCreds: null,
                reconnectTimer: null,

                dirtyFiles: new Map(),
                syncTimer: null,
                isSyncing: false,

                // Stage 2: Retry control
                syncRetryCount: 0,
                quotaPausedUntil: null
            };

            sessions.set(numberId, session);

            // Record initial session in Firestore registry ONLY if genuinely new
            if (!isAutoRestore) {
                const credsPath = path.join(authDir, 'creds.json');
                let alreadyRegistered = false;
                if (await fs.pathExists(credsPath)) {
                    try {
                        const credsData = await fs.readJson(credsPath);
                        alreadyRegistered = Boolean(credsData?.registered);
                    } catch {}
                }

                if (!alreadyRegistered) {
                    await this.updateSessionRegistry(userId, numberId, {
                        status: 'waiting',
                        registered: false
                    });
                }
            }

            await this.connectSession(userId, numberId);

            return session;
        } finally {
            this.creatingSessions.delete(creationKey);
        }
    }

    async requestPairingCode(userId, numberId, phoneNumber) {
        const session = this.getSession(userId, numberId);

        if (!session) {
            throw new Error('WhatsApp session does not exist.');
        }

        if (!session.socket) {
            throw new Error('WhatsApp socket is not ready.');
        }

        const cleanNumber = String(phoneNumber || '').replace(/\D/g, '');

        if (!cleanNumber) {
            throw new Error('Valid WhatsApp phone number is required.');
        }

        if (session.registered) {
            throw new Error('This WhatsApp session is already registered.');
        }

        await session.socket.waitForSocketOpen();

        if (
            session.socket !==
            this.getSession(userId, numberId)?.socket
        ) {
            throw new Error('WhatsApp socket was replaced before pairing.');
        }

        const code = await session.socket.requestPairingCode(cleanNumber);

        session.status = 'connecting';
        session.qr = null;

        await this.updateSessionRegistry(userId, numberId, {
            status: 'connecting'
        });

        return code;
    }

    async disconnectSession(userId, numberId = 'default') {
        userId = String(userId);
        numberId = String(numberId);

        const sessions = this.getUserSessions(userId);
        const session = sessions.get(numberId);

        if (!session) {
            return false;
        }

        // 1. Mark session stopping to block any new queueing or flushing
        session.stopping = true;

        // 2. Clear timers and pending dirty files so no sync can recreate Firestore files
        if (session.reconnectTimer) {
            clearTimeout(session.reconnectTimer);
            session.reconnectTimer = null;
        }

        if (session.syncTimer) {
            clearTimeout(session.syncTimer);
            session.syncTimer = null;
        }

        if (session.dirtyFiles) {
            session.dirtyFiles.clear();
        }

        // 3. Destroy socket with logout
        await this.destroySocket(session, { logout: true });

        // 4. Shutdown session memory
        try {
            await session.memory?.shutdown();
        } catch {}

        // 5. Delete Firestore auth files and session registry
        await this.deletePersistedAuthFiles(session);
        await this.deleteSessionRegistry(userId, numberId);

        // 6. Clear local auth directory
        await this.clearAuthDir(session.authDir);

        session.status = 'logged_out';
        sessions.delete(numberId);

        if (sessions.size === 0) {
            this.sessions.delete(userId);
        }

        return true;
    }

    async shutdown() {
        for (const [userId, sessions] of this.sessions) {
            for (const [numberId, session] of sessions) {
                session.stopping = true;

                if (session.reconnectTimer) {
                    clearTimeout(session.reconnectTimer);
                    session.reconnectTimer = null;
                }

                // Stage 2: Clear quota pause so shutdown flush can attempt
                // one final sync of any pending dirty files
                session.quotaPausedUntil = null;
            }
        }

        // Flush all pending dirty files to Firestore before exit
        await this.flushAllPendingSync();

        for (const [userId, sessions] of this.sessions) {
            for (const [numberId, session] of sessions) {
                await this.destroySocket(session);

                try {
                    await session.memory?.shutdown();
                } catch {}

                logInfo(
                    `WhatsApp session stopped for ${userId}/${numberId}`
                );
            }
        }

        this.sessions.clear();
        this.creatingSessions.clear();
    }
}

module.exports = new WhatsAppSessionManager();
module.exports.WhatsAppSessionManager = WhatsAppSessionManager;
