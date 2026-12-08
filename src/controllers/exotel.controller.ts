import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma';
import { normalizeMobile } from './auth.controller';

// Persistent directory for call session tracking
const DATA_DIR = path.join(process.cwd(), 'data');
const SESSIONS_FILE = path.join(DATA_DIR, 'call_sessions.json');
const CALL_LOGS_FILE = path.join(DATA_DIR, 'call_logs.json');

export interface CallSession {
  sessionId: string;
  scannerNumber: string; // 10-digit clean
  targetNumber: string;  // 10-digit clean or Exotel formatted
  targetType: 'owner' | 'emergency';
  targetName: string;
  plateNumber: string;
  qrToken?: string;
  createdAt: number;
  expiresAt: number; // TTL (e.g. 30 minutes)
}

// In-memory fast cache for instant sub-millisecond lookup by Exotel
const activeSessions = new Map<string, CallSession>();

export interface RecentScanInfo {
  token: string;
  targetNumber: string;
  targetType: 'owner' | 'emergency';
  targetName: string;
  plateNumber: string;
  timestamp: number;
}

export let latestScan: RecentScanInfo | null = null;

export function recordRecentScan(info: Omit<RecentScanInfo, 'timestamp'>) {
  latestScan = {
    ...info,
    timestamp: Date.now()
  };
  console.log(`[EXOTEL RECENT SCAN RECORDED] Plate: ${info.plateNumber} -> Target: ${info.targetNumber} (${info.targetType})`);
}

/** The store-review account's number is not a real owner: its calls go to the support line. */
export function redirectReviewNumber(number: string): string {
  const review = normalizeMobile(process.env.REVIEW_MOBILE || '');
  const fallback = process.env.DEFAULT_OWNER_NUMBER || '09746910890';
  return review && normalizeMobile(number) === review ? normalizeMobile(fallback) : number;
}

/**
 * The numbers a call for this QR may be routed to: its owner and their
 * emergency contacts, plus the default support number. Blocks using the
 * virtual number to ring arbitrary phones.
 */
async function allowedTargetsFor(qrToken?: string): Promise<Set<string>> {
  const allowed = new Set<string>();
  const fallback = normalizeMobile(process.env.DEFAULT_OWNER_NUMBER || '');
  if (fallback) allowed.add(fallback);
  if (!qrToken) return allowed;
  const qr = await prisma.qrCode.findUnique({
    where: { qr_token: String(qrToken) },
    include: { customer: { include: { emergency_contacts: true } } }
  }).catch(() => null);
  if (qr?.customer && qr.status === 'ACTIVE') {
    allowed.add(normalizeMobile(qr.customer.mobile));
    for (const c of qr.customer.emergency_contacts) allowed.add(normalizeMobile(c.mobile));
  }
  return allowed;
}

/**
 * Prime recent scan in memory directly from web scanner
 * Supports both GET and POST requests
 * /api/exotel/prime
 */
export const primeRecentScan = async (req: Request, res: Response) => {
  try {
    const data = { ...req.query, ...req.body };
    const token = data.token ? String(data.token) : '';
    const targetNumber = data.targetNumber ? String(data.targetNumber) : '';
    const targetType = data.targetType === 'emergency' ? 'emergency' : 'owner';
    const targetName = data.targetName ? String(data.targetName) : (targetType === 'emergency' ? 'Emergency Contact' : 'Vehicle Owner');
    const plateNumber = data.plateNumber ? String(data.plateNumber) : 'UNKNOWN';

    if (targetNumber) {
      const cleanTarget = normalizeMobile(targetNumber);
      const allowed = await allowedTargetsFor(token);
      if (!allowed.has(cleanTarget)) {
        return res.status(403).json({ success: false, error: 'This number is not linked to the scanned tag' });
      }
      recordRecentScan({
        token,
        targetNumber: redirectReviewNumber(cleanTarget),
        targetType,
        targetName,
        plateNumber
      });
      console.log(`[EXOTEL PRIME SUCCESS] Set target to ${targetType} -> ${cleanTarget} (${targetName}) for plate ${plateNumber}`);
      return res.status(200).json({ success: true, primed: { targetNumber: cleanTarget, targetType, targetName } });
    }
    return res.status(200).json({ success: false, error: 'No targetNumber provided' });
  } catch (err: any) {
    console.error('[EXOTEL PRIME ERROR]', err);
    return res.status(200).json({ success: false, error: err.message });
  }
};

// Initialize sessions from file if available
function loadSessionsFromFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(SESSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf-8'));
      const now = Date.now();
      if (Array.isArray(data)) {
        for (const s of data) {
          if (s.expiresAt > now) {
            activeSessions.set(s.scannerNumber, s);
          }
        }
      }
    }
  } catch (err: any) {
    console.error('[EXOTEL SESSIONS] Failed to load sessions:', err.message);
  }
}

// Save active sessions to file
function persistSessionsToFile() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const now = Date.now();
    const list = Array.from(activeSessions.values()).filter(s => s.expiresAt > now);
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch (err: any) {
    console.error('[EXOTEL SESSIONS] Failed to save sessions:', err.message);
  }
}

// Log call events
function logCallEvent(event: any) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    let logs: any[] = [];
    if (fs.existsSync(CALL_LOGS_FILE)) {
      try {
        logs = JSON.parse(fs.readFileSync(CALL_LOGS_FILE, 'utf-8'));
      } catch {
        logs = [];
      }
    }
    logs.unshift({
      ...event,
      timestamp: new Date().toISOString()
    });
    if (logs.length > 500) logs = logs.slice(0, 500);
    fs.writeFileSync(CALL_LOGS_FILE, JSON.stringify(logs, null, 2), 'utf-8');
  } catch (err: any) {
    console.error('[EXOTEL LOG] Failed to write log:', err.message);
  }
}

// Load existing sessions on startup
loadSessionsFromFile();

// Cleanup expired sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [key, session] of activeSessions.entries()) {
    if (session.expiresAt <= now) {
      activeSessions.delete(key);
      changed = true;
    }
  }
  if (changed) {
    persistSessionsToFile();
  }
}, 5 * 60 * 1000);

/**
 * Normalizes phone number to Exotel dialing format:
 * Standard 10-digit Indian number prefixed with '0' (e.g. 09746910890)
 */
export function formatExotelDialNumber(phone: string): string {
  const clean = normalizeMobile(phone);
  if (clean.length === 10) {
    return `0${clean}`;
  }
  if (clean.length === 12 && clean.startsWith('91')) {
    return `0${clean.slice(2)}`;
  }
  return clean || '09746910890';
}

/**
 * Register or update an active call session
 * Called by frontend when scanner taps "Call Owner" or "Call Emergency Contact"
 * POST /api/exotel/session
 */
export const registerCallSession = async (req: Request, res: Response) => {
  try {
    const {
      scannerNumber,
      targetNumber,
      targetType = 'owner',
      targetName = 'Vehicle Owner',
      plateNumber = 'UNKNOWN',
      qrToken
    } = req.body;

    const cleanScanner = normalizeMobile(scannerNumber);
    if (!cleanScanner || cleanScanner.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'A valid 10-digit scanner mobile number is required'
      });
    }

    let resolvedTarget = targetNumber;
    if (resolvedTarget) {
      const allowed = await allowedTargetsFor(qrToken);
      if (!allowed.has(normalizeMobile(String(resolvedTarget)))) {
        return res.status(403).json({ success: false, error: 'This number is not linked to the scanned tag' });
      }
    }

    // If targetNumber not directly provided, resolve from QR token
    if (!resolvedTarget && qrToken) {
      const qr = await prisma.qrCode.findUnique({
        where: { qr_token: qrToken },
        include: {
          customer: {
            include: {
              emergency_contacts: true
            }
          }
        }
      });

      if (qr?.customer) {
        if (targetType === 'emergency') {
          const emergency = qr.customer.emergency_contacts.find(c => c.is_primary) || qr.customer.emergency_contacts[0];
          resolvedTarget = emergency?.mobile || qr.customer.mobile;
        } else {
          resolvedTarget = qr.customer.mobile;
        }
      }
    }

    if (!resolvedTarget) {
      resolvedTarget = process.env.DEFAULT_OWNER_NUMBER || '09746910890';
    }

    resolvedTarget = redirectReviewNumber(String(resolvedTarget));
    const cleanTarget = normalizeMobile(resolvedTarget);
    const exotelTarget = formatExotelDialNumber(resolvedTarget);
    const virtualNumber = process.env.EXOTEL_CALLER_ID || '04954269245';

    // 30 minutes validity window for the scanner to dial
    const ttlMs = 30 * 60 * 1000;
    const now = Date.now();

    const session: CallSession = {
      sessionId: `sess_${now}_${Math.random().toString(36).substring(2, 7)}`,
      scannerNumber: cleanScanner,
      targetNumber: exotelTarget,
      targetType,
      targetName,
      plateNumber,
      qrToken,
      createdAt: now,
      expiresAt: now + ttlMs
    };

    activeSessions.set(cleanScanner, session);
    persistSessionsToFile();

    logCallEvent({
      action: 'SESSION_CREATED',
      sessionId: session.sessionId,
      scannerMasked: `+91 ••••• ••${cleanScanner.slice(-3)}`,
      targetMasked: `+91 ••••• ••${cleanTarget.slice(-3)}`,
      targetType,
      targetName,
      plateNumber,
      virtualNumber,
      exotelTarget
    });

    return res.status(200).json({
      success: true,
      message: 'Active call session registered successfully',
      virtualNumber,
      dialNumber: virtualNumber.startsWith('0') ? `+91${virtualNumber.slice(1)}` : virtualNumber,
      session: {
        sessionId: session.sessionId,
        scannerMasked: `+91 ••••• ••${cleanScanner.slice(-3)}`,
        targetMasked: `+91 ••••• ••${cleanTarget.slice(-3)}`,
        targetType,
        targetName,
        plateNumber,
        expiresAt: new Date(session.expiresAt).toISOString()
      }
    });
  } catch (error: any) {
    console.error('[EXOTEL SESSION ERROR]', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to register call session',
    });
  }
};

/**
 * EXOTEL PROGRAMMABLE CONNECT APPLET DYNAMIC URL WEBHOOK
 * 
 * Supports:
 * - HEAD: Healthcheck by Exotel (must return 200 OK application/json)
 * - GET: Standard request triggered when caller dials the ExoPhone
 * - POST: Standard fallback
 * 
 * Query / Body parameters sent by Exotel:
 * - From / CallFrom: Scanner's phone number
 * - To / CallTo: ExoPhone number dialed (04954269245)
 * - CallSid: Unique Exotel Call ID
 * - Direction: "incoming"
 * 
 * JSON Response features:
 * - Automatic 90-second conversation cutoff ("time_limit": 90, "max_conversation_duration": 90)
 * - Recording DISABLED ("record": false) to minimize credit usage!
 * - Ring timeout 25 seconds
 */
export const handleConnectApplet = async (req: Request, res: Response) => {
  // Always set Content-Type to application/json as required by Exotel
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  // Support HEAD request (Exotel URL validation check)
  if (req.method === 'HEAD') {
    return res.status(200).end();
  }

  try {
    const rawFrom = req.query.From || req.query.CallFrom || req.body?.From || req.body?.CallFrom || '';
    const rawTo = req.query.To || req.query.CallTo || req.body?.To || req.body?.CallTo || '';
    const callSid = req.query.CallSid || req.body?.CallSid || '';
    const direction = req.query.Direction || req.body?.Direction || 'incoming';
    const format = req.query.format || (req.headers.accept?.includes('text/plain') ? 'text' : 'json');

    const cleanCaller = normalizeMobile(String(rawFrom));
    const virtualNumber = String(rawTo) || process.env.EXOTEL_CALLER_ID || '04954269245';

    let resolvedTargetNumber = '';
    let matchedSession: CallSession | null = null;

    // 1. Check in-memory active sessions for this caller
    if (cleanCaller && activeSessions.has(cleanCaller)) {
      const sess = activeSessions.get(cleanCaller)!;
      if (sess.expiresAt > Date.now()) {
        matchedSession = sess;
        resolvedTargetNumber = sess.targetNumber;
      } else {
        activeSessions.delete(cleanCaller);
      }
    }

    // 1.5. If no caller-specific session, route to the latest scanned vehicle (within 15 minutes)
    if (!resolvedTargetNumber && latestScan && (Date.now() - latestScan.timestamp < 15 * 60 * 1000) && latestScan.targetNumber) {
      resolvedTargetNumber = formatExotelDialNumber(latestScan.targetNumber);
      console.log(`[EXOTEL RECENT SCAN MATCH] Caller ${cleanCaller} routed to recent scan for vehicle (${latestScan.plateNumber}): ${resolvedTargetNumber}`);
    }

    // 2. If no active session, check database if caller is an existing customer or recent scan
    if (!resolvedTargetNumber && cleanCaller) {
      try {
        const customer = await Promise.race([
          prisma.customer.findFirst({
            where: {
              OR: [
                { mobile: cleanCaller },
                { mobile: `+91${cleanCaller}` },
                { mobile: `0${cleanCaller}` }
              ]
            },
            include: {
              emergency_contacts: true
            }
          }),
          new Promise<null>((_, reject) => setTimeout(() => reject(new Error('DB Timeout')), 800))
        ]);

        if (customer) {
          const primaryEmer = customer.emergency_contacts.find(c => c.is_primary) || customer.emergency_contacts[0];
          if (primaryEmer?.mobile) {
            resolvedTargetNumber = formatExotelDialNumber(primaryEmer.mobile);
          } else {
            resolvedTargetNumber = formatExotelDialNumber(customer.mobile);
          }
        }
      } catch (dbErr) {
        console.warn('[EXOTEL CONNECT DB LOOKUP ERROR]', dbErr);
      }
    }

    // 3. Fallback to default owner number if no session or database match
    if (!resolvedTargetNumber) {
      resolvedTargetNumber = formatExotelDialNumber(process.env.DEFAULT_OWNER_NUMBER || '09746910890');
    }

    // Guard against ringing caller back to themselves if matched
    if (normalizeMobile(resolvedTargetNumber) === cleanCaller) {
      const defaultOwner = process.env.DEFAULT_OWNER_NUMBER || '09746910890';
      if (cleanCaller !== normalizeMobile(defaultOwner)) {
        resolvedTargetNumber = formatExotelDialNumber(defaultOwner);
      }
    }

    const cleanDigits = normalizeMobile(resolvedTargetNumber);
    const stdTarget = `0${cleanDigits.length === 10 ? cleanDigits : cleanDigits.slice(-10)}`;
    const e164Target = cleanDigits.length === 10 ? `+91${cleanDigits}` : (cleanDigits.startsWith('91') ? `+${cleanDigits}` : `+91${cleanDigits}`);
    const virtualE164 = virtualNumber.startsWith('+') 
      ? virtualNumber 
      : (virtualNumber.startsWith('0') ? `+91${virtualNumber.slice(1)}` : `+91${virtualNumber}`);

    console.log(`[EXOTEL FAST CONNECT] CallSid: ${callSid} | Caller: ${cleanCaller} -> Routed to: ${stdTarget} (${matchedSession ? matchedSession.targetName : 'Immediate Target'})`);

    // Non-blocking asynchronous logging
    setImmediate(() => {
      logCallEvent({
        action: 'CALL_ROUTED',
        callSid,
        direction,
        caller: cleanCaller,
        routedTo: stdTarget,
        targetName: matchedSession?.targetName || 'Default Relay',
        plateNumber: matchedSession?.plateNumber || 'UNKNOWN',
        timeLimitSeconds: 90,
        record: false
      });
    });

    // Plain text format support if requested
    if (format === 'text') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(stdTarget);
    }

    /**
     * Ultra-Fast Exotel Programmable Connect JSON Response
     * 
     * Key optimizations for instant 1st-ring connection:
     * 1. EXACTLY ONE number in all destination fields (stdTarget: "09746910890").
     *    Never pass arrays of multiple numbers or duplicate entries!
     * 2. Domestic format "0XXXXXXXXXX" connects instantly through Exotel's Indian telecom switch without prefix translation delay.
     * 3. music_on_hold: operator_tone ensures instant ring tone without hold delay.
     * 4. fetch_after_attempt: false prevents re-query loops.
     * 5. max_conversation_duration: 90 auto-disconnects at 90 seconds.
     */
    const responsePayload = {
      fetch_after_attempt: false,
      destination: {
        numbers: [stdTarget]
      },
      outgoing_phone_number: virtualE164,
      record: false,
      max_ringing_duration: 25,
      max_conversation_duration: 90,
      time_limit: 90,
      music_on_hold: {
        type: 'operator_tone'
      },
      dial_whom: stdTarget,
      select: 'first',
      people: {
        number: [stdTarget]
      },
      properties: {
        record: 'false',
        timeout: 25,
        max_conversation_duration: 90,
        max_conversation_time: 90,
        time_limit: 90,
        outgoing_phone: virtualE164
      }
    };

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Connection', 'keep-alive');
    return res.status(200).json(responsePayload);
  } catch (error: any) {
    console.error('[EXOTEL CONNECT APPLET ERROR]', error);
    const fallbackClean = normalizeMobile(process.env.DEFAULT_OWNER_NUMBER || '09746910890');
    const fallbackStd = `0${fallbackClean}`;
    const virtualE164 = `+91${(process.env.EXOTEL_CALLER_ID || '04954269245').replace(/^0/, '')}`;
    
    // Always return a valid 200 OK so Exotel never fails to connect
    return res.status(200).json({
      fetch_after_attempt: false,
      destination: {
        numbers: [fallbackStd]
      },
      outgoing_phone_number: virtualE164,
      record: false,
      max_ringing_duration: 25,
      max_conversation_duration: 90,
      time_limit: 90,
      music_on_hold: {
        type: 'operator_tone'
      },
      dial_whom: fallbackStd,
      select: 'first',
      people: { number: [fallbackStd] },
      properties: {
        record: 'false',
        timeout: 25,
        max_conversation_duration: 90,
        max_conversation_time: 90,
        time_limit: 90
      }
    });
  }
};

/**
 * Passthru Applet Handler (For Flow Builder configurations using Passthru applet)
 * Responds with HTTP 200 OK to continue along the success branch
 */
export const handlePassthruApplet = (req: Request, res: Response) => {
  if (req.method === 'HEAD') {
    return res.status(200).end();
  }
  return res.status(200).json({
    status: 'ok',
    message: 'Passthru verified',
    timestamp: new Date().toISOString()
  });
};

/**
 * Call Status Callback Handler
 * Receives final call status when call completes or disconnects
 * POST /api/exotel/callback
 */
export const handleCallStatusCallback = (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const query = req.query || {};
    const callData = { ...query, ...body };

    logCallEvent({
      action: 'CALL_STATUS_CALLBACK',
      callSid: callData.CallSid || callData.call_sid,
      status: callData.Status || callData.status,
      duration: callData.Duration || callData.duration || 0,
      recordingUrl: callData.RecordingUrl || null
    });

    console.log(`[EXOTEL STATUS CALLBACK] CallSid: ${callData.CallSid} | Status: ${callData.Status} | Duration: ${callData.Duration}s`);

    return res.status(200).json({ success: true, message: 'Status logged' });
  } catch (error: any) {
    console.error('[EXOTEL CALLBACK ERROR]', error);
    return res.status(200).json({ success: true });
  }
};

/**
 * Status and Health Endpoint
 * GET /api/exotel/status
 */
export const getExotelStatus = (req: Request, res: Response) => {
  const activeCount = Array.from(activeSessions.values()).filter(s => s.expiresAt > Date.now()).length;
  return res.status(200).json({
    service: 'Vyra Connect Exotel Programmable Relay',
    configured: {
      accountSid: process.env.EXOTEL_ACCOUNT_SID ? 'configured' : 'missing',
      callerId: process.env.EXOTEL_CALLER_ID || '04954269245',
      defaultOwner: process.env.DEFAULT_OWNER_NUMBER || '09746910890',
      autoDisconnectSeconds: 90,
      recordingEnabled: false
    },
    activeSessionsCount: activeCount,
    dynamicConnectUrl: 'https://api.vyraconnect.in/api/exotel/connect',
    timestamp: new Date().toISOString()
  });
};

