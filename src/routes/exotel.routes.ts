import { Router } from 'express';
import {
  handleConnectApplet,
  handlePassthruApplet,
  registerCallSession,
  primeRecentScan,
  handleCallStatusCallback,
  getExotelStatus
} from '../controllers/exotel.controller';

const router = Router();

// Connect Applet Dynamic URL - Handles HEAD, GET, POST
router.head('/connect', handleConnectApplet);
router.get('/connect', handleConnectApplet);
router.post('/connect', handleConnectApplet);

// Passthru Applet - Handles HEAD, GET, POST
router.head('/passthru', handlePassthruApplet);
router.get('/passthru', handlePassthruApplet);
router.post('/passthru', handlePassthruApplet);

// Session registration from web scanner
router.post('/session', registerCallSession);
router.post('/prime', primeRecentScan);
router.get('/prime', primeRecentScan);

// Status and callbacks
router.post('/callback', handleCallStatusCallback);
router.get('/status', getExotelStatus);

export default router;

