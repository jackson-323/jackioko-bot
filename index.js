require('dotenv').config();

const express = require('express');
const path = require('path');
const session = require('express-session');
const authRoutes = require('./web/routes/auth');
const archiveRoutes = require('./web/routes/archive');
const managementRoutes = require('./web/routes/management');
const whatsappSessionManager = require('./web/whatsapp/session-manager');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const NodeCache = require('node-cache');
const {
  default: makeWASocket,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} = require('@whiskeysockets/baileys');

const config = require('./config');
const { ensureDatabase, readJson, writeJson, updateJson } = require('./lib/database');
const { loadCommands, watchCommands } = require('./lib/loader');
const { handleMessage } = require('./lib/handler');
const { logInfo, logError } = require('./lib/logger');
const { serializeMessage } = require('./lib/serialize');
const { backupDatabase } = require('./lib/backup');
const cohere = require('./lib/cohere');
const cohereStyle = require('./lib/cohere-style');
const assistant = require('./modules/assistant');
const memory = require('./modules/memory');
const accountAiSettings = require('./modules/account-ai-settings');

const appState = {
  socket: null,
  commands: new Map(),
  aliases: new Map(),
  startedAt: Date.now(),
  status: 'starting',
  lastDisconnect: null,
  reconnects: 0,
  messages: 0,
  commandsUsed: 0
};

whatsappSessionManager.setCommandState(appState);

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.env.NODE_ENV === 'production' ? undefined : {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'SYS:standard' }
  }
});

const retryCounterCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });

async function startHttpServer() {
  await whatsappSessionManager.init();
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Middleware
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Login sessions
  const isProduction = process.env.NODE_ENV === 'production';

  const sessionSecret =
    process.env.SESSION_SECRET ||
    (isProduction
      ? (() => {
          throw new Error('SESSION_SECRET is required in production');
        })()
      : 'techword-md-development-secret');

  app.use(
    session({
      secret: sessionSecret,

      resave: false,
      saveUninitialized: false,

      cookie: {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 24 * 30
      }
    })
  );

  // Authentication API
  app.use('/api/auth', authRoutes);
  app.use('/api/archive', archiveRoutes);
  app.use('/api/management', managementRoutes);

  // ================================
  // WhatsApp Pairing
  // ================================
    app.post('/api/whatsapp/pair', async (req, res) => {
    try {
      if (!req.session.userId) {
        return res.status(401).json({
          success: false,
          message: 'You must be logged in.'
        });
      }

      const {
        phoneNumber,
        numberId = 'default'
      } = req.body;

      if (!phoneNumber) {
        return res.status(400).json({
          success: false,
          message: 'WhatsApp phone number is required.'
        });
      }

      const pairingCode =
        await whatsappSessionManager.requestPairingCode(
          req.session.userId,
          numberId,
          phoneNumber
        );

      return res.json({
        success: true,
        pairingCode
      });
    } catch (error) {
      logError(
        'Web WhatsApp pairing failed',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error.message ||
          'Failed to generate WhatsApp pairing code.'
      });
    }
  });


  // ================================
  // Website
  // ================================
  // ================================
  // Web WhatsApp QR
  // ================================

  app.post('/api/whatsapp/start', async (req, res) => {
    try {
      if (!req.session.userId) {
        return res.status(401).json({
          success: false,
          message: 'You must be logged in.'
        });
      }

      const numberId =
        req.body?.numberId ||
        'default';

      await whatsappSessionManager.createSession(
        req.session.userId,
        numberId
      );

      return res.json({
        success: true,
        message: 'WhatsApp session started.'
      });

    } catch (error) {
      logError(
        'Failed to start web WhatsApp session',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error.message ||
          'Failed to start WhatsApp session.'
      });
    }
  });

  app.get('/api/whatsapp/qr', (req, res) => {
    if (!req.session.userId) {
      return res.status(401).json({
        success: false,
        message: 'You must be logged in.'
      });
    }

    const numberId =
      req.query.numberId ||
      'default';

    const status =
      whatsappSessionManager.getSessionStatus(
        req.session.userId,
        numberId
      );

    return res.json({
      success: true,
      qr: status.qr || null,
      status: status.status,
      connected: status.connected
    });
  });

  app.get('/api/whatsapp/sessions', (req, res) => {
    if (!req.session.userId) {
      return res.status(401).json({
        success: false,
        message: 'You must be logged in.'
      });
    }

    const sessions =
      whatsappSessionManager.getAllSessionStatuses(
        req.session.userId
      );

    return res.json({
      success: true,
      sessions
    });
  });

  app.post('/api/whatsapp/disconnect', async (req, res) => {
    try {
      if (!req.session.userId) {
        return res.status(401).json({
          success: false,
          message: 'You must be logged in.'
        });
      }

      const numberId =
        req.body?.numberId ||
        'default';

      const disconnected =
        await whatsappSessionManager.disconnectSession(
          req.session.userId,
          numberId
        );

      return res.json({
        success: true,
        disconnected
      });
    } catch (error) {
      logError(
        'Failed to disconnect web WhatsApp session',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          error.message ||
          'Failed to disconnect WhatsApp session.'
      });
    }
  });
  app.use(
    express.static(
      path.join(__dirname, 'web', 'public')
    )
  );

  // ================================
  // Health Check
  // ================================
  app.get('/api/health', (req, res) => {
    return res.json({
      success: true,
      service: 'JACKIOKO TEC Web',
      status: appState.status
    });
  });

  // ================================
  // Existing Bot Status
  // ================================
  app.get('/status', (req, res) => {
    const memoryUsage = process.memoryUsage();

    return res.json({
      ok: true,
      bot: config.botName,
      mode: config.mode,
      version: config.version,
      status: appState.status,
      startedAt:
        new Date(appState.startedAt).toISOString(),
      uptime: process.uptime(),
      reconnects: appState.reconnects,
      messages: appState.messages,
      commandsUsed: appState.commandsUsed,
      commandsLoaded: appState.commands.size,
      memory: memoryUsage
    });
  });

  // ================================
  // Ping
  // ================================
  app.get('/ping', (req, res) => {
    return res.json({
      ok: true,
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    });
  });

  // ================================
  // Start Web Server
  // ================================
  const port = Number(
    process.env.PORT ||
    process.env.WEB_PORT ||
    3000
  );

  app.listen(port, () => {
    logInfo(
      `JACKIOKO TEC web/status server listening on ${port}`
    );
  });
}


async function startBot() {
  await ensureDatabase();

  // Initialize memory system if enabled
  if (config.memory.enabled) {
    try {
      await memory.init();
      logInfo('Memory system initialized');
    } catch (error) {
      logError('Memory system initialization failed', error);
    }
  }

  const settings = readJson('settings.json');
  writeJson('settings.json', { ...settings, startedAt: new Date().toISOString() });

  const loaded = loadCommands();
  appState.commands = loaded.commands;
  appState.aliases = loaded.aliases;
  watchCommands((next) => {
    appState.commands = next.commands;
    appState.aliases = next.aliases;
    logInfo(`Hot reload complete: ${next.commands.size} commands`);
  });

  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    browser: Browsers.ubuntu(config.botName),
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    msgRetryCounterCache: retryCounterCache,
    markOnlineOnConnect: true,
    generateHighQualityLinkPreview: true,
    syncFullHistory: false,
    shouldIgnoreJid: (jid) => jid?.endsWith('@newsletter')
  });

  appState.socket = sock;
  cohereStyle.installSocket(sock, 'main');

  // initialize assistant with socket (non-blocking)
  try { assistant.init(sock).catch(()=>{}); } catch(e){}

  if (!sock.authState.creds.registered && config.loginMethod === 'pair') {
    const phoneNumber = config.pairingNumber.replace(/\D/g, '');
    if (!phoneNumber) {
      logInfo('PAIRING_NUMBER is empty; falling back to QR login.');
    } else {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(phoneNumber);
          logInfo(`Pair code for ${phoneNumber}: ${code}`);
        } catch (error) {
          logError('Failed to request pair code', error);
        }
      }, 2500);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && config.loginMethod !== 'pair') {
      logInfo('Scan this QR code with WhatsApp Linked Devices:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      appState.status = 'connected';
      appState.reconnects = 0;
      logInfo(`${config.botName} connected as ${sock.user?.id || 'unknown'}`);
    }

    if (connection === 'close') {
      appState.status = 'disconnected';
      cohere.cancelPendingReplies('main');
      appState.lastDisconnect = new Date().toISOString();
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      logError(`Connection closed (${statusCode || 'unknown'}). Reconnect: ${shouldReconnect}`, lastDisconnect?.error);

      if (shouldReconnect) {
        appState.reconnects += 1;
        const delay = Math.min(30000, 3000 * appState.reconnects);
        setTimeout(startBot, delay);
      } else {
        logInfo('Session logged out. Delete auth_info_baileys and login again.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type === 'append') {
      for (const raw of messages) {
        if (!raw.key?.fromMe) continue;
        const message = serializeMessage(sock, raw);
        if (!message) continue;
        void cohereStyle.observeMessage(sock, message, 'main').catch((error) => {
          logInfo(`[COHERE STYLE] owner message learning failed (${error.name || 'Error'})`);
        });
      }
      return;
    }
    if (type !== 'notify') return;
    for (const raw of messages) {
      const message = serializeMessage(sock, raw);
      if (!message) continue;
      void cohereStyle.observeMessage(sock, message, 'main').catch((error) => {
        logInfo(`[COHERE STYLE] owner message learning failed (${error.name || 'Error'})`);
      });
      appState.messages += 1;
      try { await memory.observe(sock, message); } catch(e){}
      let assistantResult;
      try {
        const aiSettings = accountAiSettings.get('main');
        if (message.fromMe || (
          cohere.isEligible(sock, message, aiSettings) &&
          !accountAiSettings.isQuietHours(aiSettings)
        )) {
          assistantResult = await assistant.observe(sock, message, {
            sendReply: (reply, target) => cohere.sendPreparedReply(sock, target, reply, { scope: 'main' }),
            startTyping: (target) => cohere.startTyping(
              sock,
              target.chat,
              accountAiSettings.get('main')
            )
          });
        }
      } catch (error) {
        logError('Assistant message observation failed', error);
      }
      await handleMessage(sock, message, appState);
      if (!assistantResult?.autoReply && !assistantResult?.handled) {
        void cohere.replyToIncoming(sock, message, {
          scope: 'main',
          isCurrent: () => appState.socket === sock
        });
      }
    }
  });

  sock.ev.on('group-participants.update', async (event) => {
    const { handleGroupParticipantsUpdate } = require('./events/groupParticipants');
    await handleGroupParticipantsUpdate(sock, event);
  });

  sock.ev.on('messages.update', async (events) => {
    const { handleMessageUpdate } = require('./events/messageUpdate');
    for (const event of events) await handleMessageUpdate(sock, event);
  });

  setInterval(() => backupDatabase().catch((error) => logError('Database backup failed', error)), config.backupIntervalMs);
}

process.on('uncaughtException', (error) => {
  logError('Uncaught exception', error);
});

process.on('unhandledRejection', (error) => {
  logError('Unhandled rejection', error);
});

let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logInfo(`Received ${signal}. Shutting down gracefully...`);
  try {
    if (whatsappSessionManager && typeof whatsappSessionManager.shutdown === 'function') {
      await whatsappSessionManager.shutdown();
    }
  } catch (error) {
    logError('WhatsApp session manager shutdown error', error);
  }
  try {
    await memory.shutdown();
  } catch (error) {
    logError('Memory shutdown error', error);
  }
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

startHttpServer().catch((error) => logError('HTTP server failed', error));
startBot().catch((error) => logError('Bot startup failed', error));


